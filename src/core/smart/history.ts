import crypto from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationError } from '../errors';
import type {
  DurationMeasurement,
  HistoryKey,
  HistoryPodMetrics,
  HistoryRecord,
  HistoryRunEntry,
  HistoryScenarioStats,
} from './types';

const MAX_RUNS_PER_RECORD = 20;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface SaveCalibrationInput {
  durationSec: number;
  scenarios: Record<string, HistoryScenarioStats>;
  podMetrics?: HistoryPodMetrics;
  recordedAt?: string;
  scriptName?: string;
}

export interface SaveRunRecordInput {
  runName?: string;
  optionsHash?: string;
  parallelism: number;
  exitCode: number;
  scenarios: Record<string, HistoryScenarioStats>;
  podMetrics?: HistoryPodMetrics;
  recordedAt?: string;
  scriptName?: string;
}

export interface BestHistoryMeasurement {
  measurements: Record<string, DurationMeasurement>;
  podMetrics?: HistoryPodMetrics;
  source: 'calibrated' | 'learned';
  recordedAt: string;
}

export interface HistoryExportBundle {
  version: 1;
  exportedAt: string;
  records: HistoryRecord[];
}

export interface HistoryImportResult {
  imported: number;
  merged: number;
  skipped: number;
}

function normalizeHistoryKey(key: HistoryKey): HistoryKey {
  return {
    codeHash: key.codeHash.trim().toLowerCase(),
    context: key.context.trim() || 'default',
    namespace: key.namespace.trim() || 'default',
    profileKey: key.profileKey.trim() || 'default',
  };
}

function sanitizeSegment(input: string, maxLen: number): string {
  const clean = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return clean || 'x';
}

export function buildHistoryKeyId(key: HistoryKey): string {
  const norm = normalizeHistoryKey(key);
  const canonicalTuple = `${norm.codeHash}\0${norm.context}\0${norm.namespace}\0${norm.profileKey}`;
  const digest = crypto.createHash('sha256').update(canonicalTuple, 'utf8').digest('hex').slice(0, 10);
  const codePart = sanitizeSegment(norm.codeHash, 12);
  const nsPart = sanitizeSegment(norm.namespace, 16);
  return `${codePart}_${nsPart}_${digest}`;
}

function toDurationMeasurements(
  scenarios: Record<string, HistoryScenarioStats>,
  source: 'calibrated' | 'learned',
  recordedAt: string,
  podMetrics?: HistoryPodMetrics,
): Record<string, DurationMeasurement> {
  const out: Record<string, DurationMeasurement> = {};
  for (const [name, stats] of Object.entries(scenarios)) {
    out[name] = {
      avgSec: stats.avgSec,
      p50Sec: stats.p50Sec,
      p95Sec: stats.p95Sec,
      p99Sec: stats.p99Sec,
      maxSec: stats.maxSec,
      samples: stats.samples,
      source,
      measuredAt: recordedAt,
      ...(podMetrics?.cpuCoresPerIterPerSec !== undefined
        ? { cpuCoresPerIterPerSec: podMetrics.cpuCoresPerIterPerSec }
        : {}),
      ...(podMetrics?.memoryBytesPerVU !== undefined
        ? { memoryBytesPerVU: podMetrics.memoryBytesPerVU }
        : {}),
    };
  }
  return out;
}

function isWithinMaxAge(isoTimestamp: string, maxAgeDays: number, nowMs: number): boolean {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) {
    return false;
  }
  const ageMs = nowMs - ts;
  return ageMs <= maxAgeDays * MS_PER_DAY;
}

function isLearnableExitCode(exitCode: number): boolean {
  // 0 = OK, 99 = thresholds failed (still valid latency observations); exclude OOM/infra/script crashes
  return exitCode === 0 || exitCode === 99;
}

export class HistoryStore {
  readonly baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? path.join(os.homedir(), '.k6ctl', 'history');
  }

  getKeyId(key: HistoryKey): string {
    return buildHistoryKeyId(key);
  }

  private getRecordPath(id: string): string {
    return path.join(this.baseDir, `${id}.json`);
  }

  private async writeRecord(record: HistoryRecord): Promise<void> {
    await fs.mkdir(this.baseDir, { recursive: true });
    const filePath = this.getRecordPath(record.id);
    const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    await fs.rename(tmpPath, filePath);
  }

  private async readRecordFile(filePath: string): Promise<HistoryRecord | null> {
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as HistoryRecord;
      if (!parsed || parsed.version !== 1 || !parsed.key || !parsed.id) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async get(keyOrId: HistoryKey | string): Promise<HistoryRecord | null> {
    if (typeof keyOrId !== 'string') {
      const id = this.getKeyId(keyOrId);
      return this.readRecordFile(this.getRecordPath(id));
    }

    const direct = await this.readRecordFile(this.getRecordPath(keyOrId));
    if (direct) {
      return direct;
    }

    // Allow unique prefix lookup by id
    const all = await this.list();
    const matches = all.filter((r) => r.id.startsWith(keyOrId));
    if (matches.length === 1) {
      return matches[0];
    }
    return null;
  }

  async list(): Promise<HistoryRecord[]> {
    if (!existsSync(this.baseDir)) {
      return [];
    }

    const entries = await fs.readdir(this.baseDir);
    const records: HistoryRecord[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const rec = await this.readRecordFile(path.join(this.baseDir, entry));
      if (rec) {
        records.push(rec);
      }
    }

    records.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return records;
  }

  async saveCalibration(key: HistoryKey, input: SaveCalibrationInput): Promise<HistoryRecord> {
    const normKey = normalizeHistoryKey(key);
    const id = this.getKeyId(normKey);
    const now = input.recordedAt ?? new Date().toISOString();
    const existing = await this.readRecordFile(this.getRecordPath(id));

    const record: HistoryRecord = existing
      ? {
          ...existing,
          scriptName: input.scriptName ?? existing.scriptName,
          updatedAt: now,
          calibration: {
            recordedAt: now,
            durationSec: input.durationSec,
            scenarios: { ...input.scenarios },
            ...(input.podMetrics ? { podMetrics: { ...input.podMetrics } } : {}),
          },
        }
      : {
          version: 1,
          id,
          key: normKey,
          ...(input.scriptName ? { scriptName: input.scriptName } : {}),
          createdAt: now,
          updatedAt: now,
          calibration: {
            recordedAt: now,
            durationSec: input.durationSec,
            scenarios: { ...input.scenarios },
            ...(input.podMetrics ? { podMetrics: { ...input.podMetrics } } : {}),
          },
          runs: [],
        };

    await this.writeRecord(record);
    return record;
  }

  async saveRunRecord(key: HistoryKey, input: SaveRunRecordInput): Promise<HistoryRecord> {
    const normKey = normalizeHistoryKey(key);
    const id = this.getKeyId(normKey);
    const now = input.recordedAt ?? new Date().toISOString();
    const existing = await this.readRecordFile(this.getRecordPath(id));

    const newRun: HistoryRunEntry = {
      ...(input.runName ? { runName: input.runName } : {}),
      recordedAt: now,
      ...(input.optionsHash ? { optionsHash: input.optionsHash } : {}),
      parallelism: input.parallelism,
      exitCode: input.exitCode,
      scenarios: { ...input.scenarios },
      ...(input.podMetrics ? { podMetrics: { ...input.podMetrics } } : {}),
    };

    const runs = [...(existing?.runs ?? []), newRun].slice(-MAX_RUNS_PER_RECORD);

    const record: HistoryRecord = existing
      ? {
          ...existing,
          scriptName: input.scriptName ?? existing.scriptName,
          updatedAt: now,
          runs,
        }
      : {
          version: 1,
          id,
          key: normKey,
          ...(input.scriptName ? { scriptName: input.scriptName } : {}),
          createdAt: now,
          updatedAt: now,
          runs,
        };

    await this.writeRecord(record);
    return record;
  }

  /**
   * Returns the best available non-expired measurement for a composite key (§9.3).
   * Priority: recent calibration > recent valid run (learned).
   */
  async getBestMeasurement(
    key: HistoryKey,
    maxAgeDays = 14,
    now: Date = new Date(),
  ): Promise<BestHistoryMeasurement | null> {
    const record = await this.get(key);
    if (!record) {
      return null;
    }

    const nowMs = now.getTime();

    if (
      record.calibration &&
      Object.keys(record.calibration.scenarios).length > 0 &&
      isWithinMaxAge(record.calibration.recordedAt, maxAgeDays, nowMs)
    ) {
      return {
        measurements: toDurationMeasurements(
          record.calibration.scenarios,
          'calibrated',
          record.calibration.recordedAt,
          record.calibration.podMetrics,
        ),
        podMetrics: record.calibration.podMetrics,
        source: 'calibrated',
        recordedAt: record.calibration.recordedAt,
      };
    }

    // Fallback to most recent valid learned run within maxAgeDays
    const sortedRuns = record.runs
      .slice()
      .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt));

    for (const run of sortedRuns) {
      if (!isLearnableExitCode(run.exitCode)) continue;
      if (Object.keys(run.scenarios).length === 0) continue;
      if (!isWithinMaxAge(run.recordedAt, maxAgeDays, nowMs)) continue;

      return {
        measurements: toDurationMeasurements(
          run.scenarios,
          'learned',
          run.recordedAt,
          run.podMetrics,
        ),
        podMetrics: run.podMetrics,
        source: 'learned',
        recordedAt: run.recordedAt,
      };
    }

    return null;
  }

  async remove(keyOrId: HistoryKey | string): Promise<boolean> {
    const existing = await this.get(keyOrId);
    if (!existing) {
      return false;
    }
    const filePath = this.getRecordPath(existing.id);
    if (!existsSync(filePath)) {
      return false;
    }
    await fs.rm(filePath, { force: true });
    return true;
  }

  async exportJson(filter?: Partial<HistoryKey>): Promise<string> {
    let records = await this.list();
    if (filter) {
      records = records.filter((rec) => {
        if (filter.codeHash && rec.key.codeHash !== filter.codeHash.trim().toLowerCase()) {
          return false;
        }
        if (filter.context && rec.key.context !== filter.context.trim()) {
          return false;
        }
        if (filter.namespace && rec.key.namespace !== filter.namespace.trim()) {
          return false;
        }
        if (filter.profileKey && rec.key.profileKey !== filter.profileKey.trim()) {
          return false;
        }
        return true;
      });
    }

    const bundle: HistoryExportBundle = {
      version: 1,
      exportedAt: new Date().toISOString(),
      records,
    };
    return `${JSON.stringify(bundle, null, 2)}\n`;
  }

  async importJson(
    jsonText: string,
    opts: { overwrite?: boolean } = {},
  ): Promise<HistoryImportResult> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      throw new ValidationError('Invalid history JSON payload.', { cause: err });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationError('Invalid history export format: expected JSON object.');
    }

    const bundle = parsed as Partial<HistoryExportBundle>;
    if (bundle.version !== 1 || !Array.isArray(bundle.records)) {
      throw new ValidationError(
        'Invalid history export format: expected { version: 1, records: [...] }.',
      );
    }

    let imported = 0;
    let merged = 0;
    let skipped = 0;

    for (const rawRecord of bundle.records) {
      if (!rawRecord || rawRecord.version !== 1 || !rawRecord.key || !rawRecord.key.codeHash) {
        throw new ValidationError('Invalid history record inside import bundle.');
      }

      const normKey = normalizeHistoryKey(rawRecord.key);
      const id = this.getKeyId(normKey);
      const normalizedIncoming: HistoryRecord = {
        ...rawRecord,
        id,
        key: normKey,
        runs: Array.isArray(rawRecord.runs) ? rawRecord.runs.slice(-MAX_RUNS_PER_RECORD) : [],
      };

      const existing = await this.readRecordFile(this.getRecordPath(id));
      if (!existing) {
        await this.writeRecord(normalizedIncoming);
        imported += 1;
        continue;
      }

      if (opts.overwrite) {
        await this.writeRecord(normalizedIncoming);
        imported += 1;
        continue;
      }

      // Merge calibration (keep newer) and deduplicate runs
      let changed = false;
      let mergedCalib = existing.calibration;
      if (normalizedIncoming.calibration) {
        if (
          !mergedCalib ||
          Date.parse(normalizedIncoming.calibration.recordedAt) > Date.parse(mergedCalib.recordedAt)
        ) {
          mergedCalib = normalizedIncoming.calibration;
          changed = true;
        }
      }

      const existingRunSigs = new Set(
        existing.runs.map((r) => `${r.recordedAt}|${r.runName ?? ''}|${r.exitCode}`),
      );
      const combinedRuns = [...existing.runs];
      for (const run of normalizedIncoming.runs) {
        const sig = `${run.recordedAt}|${run.runName ?? ''}|${run.exitCode}`;
        if (!existingRunSigs.has(sig)) {
          existingRunSigs.add(sig);
          combinedRuns.push(run);
          changed = true;
        }
      }

      if (!changed) {
        skipped += 1;
        continue;
      }

      combinedRuns.sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
      const updatedAt =
        Date.parse(normalizedIncoming.updatedAt) > Date.parse(existing.updatedAt)
          ? normalizedIncoming.updatedAt
          : existing.updatedAt;

      await this.writeRecord({
        ...existing,
        scriptName: existing.scriptName ?? normalizedIncoming.scriptName,
        updatedAt,
        calibration: mergedCalib,
        runs: combinedRuns.slice(-MAX_RUNS_PER_RECORD),
      });
      merged += 1;
    }

    return { imported, merged, skipped };
  }
}
