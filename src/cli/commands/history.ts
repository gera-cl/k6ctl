import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { UserAbortError, ValidationError } from '../../core/errors';
import type { HistoryStore } from '../../core/smart/history';
import type { HistoryRecord } from '../../core/smart/types';
import { formatBytesToK8sMemory, formatDuration } from '../../core/units';
import { bold, cyan, dim, green, yellow } from '../../ui/colors';
import { isStructuredOutput, printStructured } from '../../ui/output';
import { confirmPrompt } from '../../ui/prompts';
import { renderTable } from '../../ui/table';
import {
  extractGlobalFlags,
  initRuntimeContext,
  type ProgramDependencies,
  type RuntimeContext,
} from '../context';

function formatTimestampShort(iso?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

async function resolveHistoryRecord(
  store: HistoryStore,
  idOrHash: string,
): Promise<HistoryRecord> {
  const trimmed = idOrHash.trim();
  if (!trimmed) {
    throw new ValidationError('History record ID or code-hash cannot be empty.');
  }

  const direct = await store.get(trimmed);
  if (direct) {
    return direct;
  }

  const all = await store.list();
  const lower = trimmed.toLowerCase();
  const idMatches = all.filter((r) => r.id.toLowerCase().startsWith(lower));
  if (idMatches.length === 1) {
    return idMatches[0];
  }
  if (idMatches.length > 1) {
    throw new ValidationError(
      `History identifier "${trimmed}" is ambiguous. Matching IDs: ${idMatches.map((r) => r.id).join(', ')}.`,
    );
  }

  const hashMatches = all.filter((r) => r.key.codeHash.toLowerCase().startsWith(lower));
  if (hashMatches.length === 1) {
    return hashMatches[0];
  }
  if (hashMatches.length > 1) {
    throw new ValidationError(
      `Code hash "${trimmed}" matches multiple records: ${hashMatches.map((r) => r.id).join(', ')}.`,
      { hint: 'Specify the full history ID from `k6ctl auto history ls`.' },
    );
  }

  throw new ValidationError(`History record "${trimmed}" not found.`, {
    hint: 'Run `k6ctl auto history ls` to view available records.',
  });
}

async function handleHistoryList(ctx: RuntimeContext): Promise<void> {
  const store = ctx.createHistoryStore();
  const records = await store.list();

  if (isStructuredOutput(ctx.output)) {
    printStructured(records, ctx.output, ctx.stdout);
    return;
  }

  const headers = [
    'ID',
    'SCRIPT',
    'CODE_HASH',
    'CONTEXT/NS',
    'PROFILE',
    'CALIBRATED',
    'RUNS',
    'UPDATED',
  ];

  const rows = records.map((rec) => [
    rec.id,
    rec.scriptName ?? '-',
    rec.key.codeHash,
    `${rec.key.context}/${rec.key.namespace}`,
    rec.key.profileKey,
    rec.calibration ? formatTimestampShort(rec.calibration.recordedAt) : '-',
    String(rec.runs.length),
    formatTimestampShort(rec.updatedAt),
  ]);

  ctx.stdout.write(
    `${renderTable(headers, rows, {
      align: ['left', 'left', 'left', 'left', 'left', 'left', 'right', 'left'],
      emptyMessage: 'No history records found.',
    })}\n`,
  );
}

function formatHistoryDetail(rec: HistoryRecord): string {
  const lines: string[] = [];
  lines.push(`${bold(rec.id)}  ${dim(`(${rec.scriptName ?? 'unknown script'})`)}`);
  lines.push(
    `  code-hash: ${cyan(rec.key.codeHash)} · context/ns: ${rec.key.context}/${rec.key.namespace} · profile: ${rec.key.profileKey}`,
  );
  lines.push(
    `  created: ${formatTimestampShort(rec.createdAt)} · updated: ${formatTimestampShort(rec.updatedAt)}`,
  );

  lines.push('');
  if (rec.calibration) {
    lines.push(
      `${bold('Calibration')} ${dim(`(${formatTimestampShort(rec.calibration.recordedAt)}, duration: ${formatDuration(rec.calibration.durationSec)})`)}`,
    );
    const calRows = Object.entries(rec.calibration.scenarios).map(([name, s]) => [
      name,
      formatDuration(s.avgSec),
      formatDuration(s.p50Sec),
      formatDuration(s.p95Sec),
      s.p99Sec !== undefined ? formatDuration(s.p99Sec) : '-',
      String(s.samples),
      s.rate !== undefined ? `${Math.round(s.rate * 10) / 10}/s` : '-',
    ]);
    lines.push(
      renderTable(['SCENARIO', 'AVG', 'P50', 'P95', 'P99', 'SAMPLES', 'RATE'], calRows, {
        indent: 2,
        align: ['left', 'right', 'right', 'right', 'right', 'right', 'right'],
      }),
    );

    if (rec.calibration.podMetrics) {
      const pm = rec.calibration.podMetrics;
      const parts: string[] = [];
      if (pm.memoryBytesPerVU !== undefined) {
        parts.push(`mem/VU: ${formatBytesToK8sMemory(pm.memoryBytesPerVU)}`);
      }
      if (pm.cpuCoresPerIterPerSec !== undefined) {
        parts.push(`cpu/(iter/s): ${pm.cpuCoresPerIterPerSec} cores`);
      }
      if (pm.peakCpuCores !== undefined) {
        parts.push(`peak CPU: ${pm.peakCpuCores} cores`);
      }
      if (pm.peakMemoryBytes !== undefined) {
        parts.push(`peak mem: ${formatBytesToK8sMemory(pm.peakMemoryBytes)}`);
      }
      if (parts.length > 0) {
        lines.push(`  Pod metrics: ${parts.join(' · ')}`);
      }
    }
  } else {
    lines.push(`${bold('Calibration')}: ${dim('none')}`);
  }

  lines.push('');
  lines.push(`${bold(`Learned Runs (${rec.runs.length})`)}`);
  if (rec.runs.length === 0) {
    lines.push(`  ${dim('No runs recorded yet.')}`);
  } else {
    const runRows = rec.runs
      .slice()
      .reverse()
      .map((run) => {
        const scnSummary = Object.entries(run.scenarios)
          .map(([name, s]) => `${name}(p95=${formatDuration(s.p95Sec)}, n=${s.samples})`)
          .join(', ');
        return [
          formatTimestampShort(run.recordedAt),
          run.runName ?? '-',
          String(run.parallelism),
          String(run.exitCode),
          scnSummary || '-',
        ];
      });
    lines.push(
      renderTable(['DATE', 'RUN', 'PODS', 'EXIT', 'SCENARIOS'], runRows, {
        indent: 2,
        align: ['left', 'left', 'right', 'right', 'left'],
      }),
    );
  }

  return lines.join('\n');
}

export function registerHistoryCommand(parentCmd: Command, deps: ProgramDependencies = {}): void {
  const historyCmd = parentCmd
    .command('history')
    .description('Manage local auto-sizing calibration and run history')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
      await handleHistoryList(ctx);
    });

  historyCmd
    .command('ls')
    .description('List all stored history records')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
      await handleHistoryList(ctx);
    });

  historyCmd
    .command('show <id-or-hash>')
    .description('Show calibration and learned runs for a history record')
    .action(async (idOrHash: string, _opts: Record<string, unknown>, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
      const store = ctx.createHistoryStore();
      const record = await resolveHistoryRecord(store, idOrHash);

      if (isStructuredOutput(ctx.output)) {
        printStructured(record, ctx.output, ctx.stdout);
        return;
      }

      ctx.stdout.write(`${formatHistoryDetail(record)}\n`);
    });

  historyCmd
    .command('rm [id-or-hash]')
    .description('Remove one history record or all records with --all')
    .option('--all', 'Remove all local history records')
    .action(
      async (
        idOrHash: string | undefined,
        opts: { all?: boolean },
        cmd: Command,
      ) => {
        const globals = extractGlobalFlags(cmd);
        const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
        const store = ctx.createHistoryStore();

        if (!opts.all && !idOrHash) {
          throw new ValidationError('Specify a history record ID/hash or pass --all.', {
            hint: 'Example: `k6ctl auto history rm <id>` or `k6ctl auto history rm --all`.',
          });
        }

        if (opts.all) {
          const all = await store.list();
          if (all.length === 0) {
            if (isStructuredOutput(ctx.output)) {
              printStructured({ removed: [], count: 0 }, ctx.output, ctx.stdout);
            } else {
              ctx.stdout.write(`${yellow('ℹ')} History is already empty.\n`);
            }
            return;
          }

          const confirmed = await confirmPrompt(
            `Remove all ${all.length} local history record(s)?`,
            false,
            ctx.yes,
          );
          if (!confirmed) {
            throw new UserAbortError('History deletion cancelled by user.');
          }

          const removedIds: string[] = [];
          for (const rec of all) {
            if (await store.remove(rec.id)) {
              removedIds.push(rec.id);
            }
          }

          if (isStructuredOutput(ctx.output)) {
            printStructured(
              { removed: removedIds, count: removedIds.length },
              ctx.output,
              ctx.stdout,
            );
          } else {
            ctx.stdout.write(`${green('✔')} Removed ${removedIds.length} history record(s).\n`);
          }
          return;
        }

        const record = await resolveHistoryRecord(store, idOrHash!);
        await store.remove(record.id);

        if (isStructuredOutput(ctx.output)) {
          printStructured({ removed: [record.id], count: 1 }, ctx.output, ctx.stdout);
        } else {
          ctx.stdout.write(`${green('✔')} Removed history record "${record.id}".\n`);
        }
      },
    );

  historyCmd
    .command('export [file]')
    .description('Export local history records as JSON to a file or stdout')
    .action(async (fileArg: string | undefined, _opts: Record<string, unknown>, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
      const store = ctx.createHistoryStore();
      const jsonText = await store.exportJson();

      if (!fileArg) {
        ctx.stdout.write(jsonText);
        return;
      }

      const outPath = path.resolve(ctx.cwd, fileArg);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, jsonText, 'utf8');

      const parsed = JSON.parse(jsonText) as { records: unknown[] };
      if (isStructuredOutput(ctx.output)) {
        printStructured(
          { exported: true, path: outPath, count: parsed.records.length },
          ctx.output,
          ctx.stdout,
        );
      } else {
        ctx.stdout.write(
          `${green('✔')} Exported ${parsed.records.length} history record(s) to ${path.relative(ctx.cwd, outPath) || outPath}\n`,
        );
      }
    });

  historyCmd
    .command('import <file>')
    .description('Import history records from a JSON export bundle')
    .option('--overwrite', 'Overwrite existing records instead of merging')
    .action(
      async (fileArg: string, opts: { overwrite?: boolean }, cmd: Command) => {
        const globals = extractGlobalFlags(cmd);
        const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
        const store = ctx.createHistoryStore();

        const filePath = path.resolve(ctx.cwd, fileArg);
        if (!existsSync(filePath)) {
          throw new ValidationError(`History import file not found: "${fileArg}".`, {
            details: { filePath },
          });
        }

        const jsonText = await fs.readFile(filePath, 'utf8');
        const result = await store.importJson(jsonText, {
          overwrite: Boolean(opts.overwrite),
        });

        if (isStructuredOutput(ctx.output)) {
          printStructured(result, ctx.output, ctx.stdout);
        } else {
          ctx.stdout.write(
            `${green('✔')} History import complete: ${result.imported} imported, ${result.merged} merged, ${result.skipped} skipped.\n`,
          );
        }
      },
    );
}
