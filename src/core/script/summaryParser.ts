import type {
  AggregatedRunMetrics,
  AggregatedScenarioMetrics,
  K6RunnerSummaryPayload,
  LogDiagnostic,
  LogDiagnosticCode,
} from './types';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_REGEX = /\x1B\[[0-9;]*[A-Za-z]/g;
const SUMMARY_MARKER = 'K6CTL_SUMMARY ';

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_REGEX, '');
}

function isValidSummaryPayload(value: unknown): value is K6RunnerSummaryPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (obj.v !== 1) {
    return false;
  }
  if (!obj.scenarios || typeof obj.scenarios !== 'object' || Array.isArray(obj.scenarios)) {
    return false;
  }
  return true;
}

/**
 * Extracts the last valid `K6CTL_SUMMARY {...}` JSON payload from runner pod logs.
 * Handles timestamps, pod prefixes, ANSI escape sequences, and CRLF line endings.
 */
export function parseRunnerSummaryFromLogs(logs: string): K6RunnerSummaryPayload | null {
  if (!logs) {
    return null;
  }

  const lines = logs.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleanLine = stripAnsi(lines[i]).trim();
    if (!cleanLine) continue;

    const markerIdx = cleanLine.lastIndexOf(SUMMARY_MARKER);
    if (markerIdx === -1) continue;

    const jsonText = cleanLine.slice(markerIdx + SUMMARY_MARKER.length).trim();
    if (!jsonText.startsWith('{')) continue;

    try {
      const parsed = JSON.parse(jsonText) as unknown;
      if (isValidSummaryPayload(parsed)) {
        return parsed;
      }
    } catch {
      // Ignore malformed/truncated lines and keep searching earlier lines
    }
  }

  return null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Explicitly aggregates runner summaries across pods (§9.8):
 * - Counters (iterations, dropped, vus_max): exact sum across runners.
 * - Latency avg: weighted mean by iterations across runners.
 * - Percentiles (med, p95, p99, max): conservative maximum across runners (worst runner).
 * - Per-scenario VUs: estimated via Little's Law (rate * avgSec).
 */
export function aggregateRunnerSummaries(
  entries: Array<{ podName: string; payload: K6RunnerSummaryPayload }>,
): AggregatedRunMetrics {
  const pods = entries.map((e) => e.podName);
  let peakVUs = 0;
  let totalVUsMax = 0;
  let totalIterations = 0;
  let totalDropped = 0;

  const thresholdsFailedByPod: Record<string, string[]> = {};
  const failedSet = new Set<string>();

  interface ScenarioAcc {
    iterations: number;
    rate: number;
    dropped: number;
    runnerCount: number;
    weightedAvgSum: number;
    weightedIterSum: number;
    simpleAvgSum: number;
    iterRunnerCount: number;
    medMax: number;
    p95Max: number;
    p99Max: number;
    maxMax: number;
  }

  const accByScenario = new Map<string, ScenarioAcc>();

  for (const { podName, payload } of entries) {
    peakVUs += payload.vus?.max ?? payload.vus?.value ?? 0;
    totalVUsMax += payload.vus_max?.max ?? payload.vus_max?.value ?? 0;

    if (Array.isArray(payload.thresholdsFailed) && payload.thresholdsFailed.length > 0) {
      thresholdsFailedByPod[podName] = [...payload.thresholdsFailed];
      for (const th of payload.thresholdsFailed) {
        failedSet.add(th);
      }
    }

    for (const [scenarioName, scn] of Object.entries(payload.scenarios)) {
      let acc = accByScenario.get(scenarioName);
      if (!acc) {
        acc = {
          iterations: 0,
          rate: 0,
          dropped: 0,
          runnerCount: 0,
          weightedAvgSum: 0,
          weightedIterSum: 0,
          simpleAvgSum: 0,
          iterRunnerCount: 0,
          medMax: 0,
          p95Max: 0,
          p99Max: 0,
          maxMax: 0,
        };
        accByScenario.set(scenarioName, acc);
      }

      const iters = Number.isFinite(scn.iterations) ? scn.iterations : 0;
      const rate = Number.isFinite(scn.rate) ? scn.rate : 0;
      const dropped = Number.isFinite(scn.dropped) ? scn.dropped : 0;

      acc.iterations += iters;
      acc.rate += rate;
      acc.dropped += dropped;
      acc.runnerCount += 1;

      totalIterations += iters;
      totalDropped += dropped;

      if (scn.iter) {
        acc.iterRunnerCount += 1;
        acc.simpleAvgSum += scn.iter.avg;
        if (iters > 0) {
          acc.weightedAvgSum += scn.iter.avg * iters;
          acc.weightedIterSum += iters;
        }
        acc.medMax = Math.max(acc.medMax, scn.iter.med);
        acc.p95Max = Math.max(acc.p95Max, scn.iter.p95);
        acc.p99Max = Math.max(acc.p99Max, scn.iter.p99);
        acc.maxMax = Math.max(acc.maxMax, scn.iter.max);
      }
    }
  }

  const scenarios: Record<string, AggregatedScenarioMetrics> = {};
  for (const [name, acc] of accByScenario.entries()) {
    let iter: AggregatedScenarioMetrics['iter'] = null;
    if (acc.iterRunnerCount > 0) {
      const avgMs =
        acc.weightedIterSum > 0
          ? acc.weightedAvgSum / acc.weightedIterSum
          : acc.simpleAvgSum / acc.iterRunnerCount;
      iter = {
        avgMs: round2(avgMs),
        medMs: round2(acc.medMax),
        p95Ms: round2(acc.p95Max),
        p99Ms: round2(acc.p99Max),
        maxMs: round2(acc.maxMax),
      };
    }

    const rate = round4(acc.rate);
    const estimatedVUs = iter ? round2(rate * (iter.avgMs / 1000)) : 0;

    scenarios[name] = {
      scenario: name,
      iterations: acc.iterations,
      rate,
      dropped: acc.dropped,
      iter,
      estimatedVUs,
      runnerCount: acc.runnerCount,
    };
  }

  const aggregationNotes: string[] = [];
  if (entries.length > 1) {
    aggregationNotes.push(
      'Percentiles (med/p95/p99/max) are aggregated conservatively using the worst runner across pods; averages are weighted by iterations.',
    );
  }
  if (Object.keys(scenarios).length > 0) {
    aggregationNotes.push(
      'Per-scenario VUs are estimated via Little\'s Law (rate × avg iteration duration); k6 reports active VUs globally.',
    );
  }

  return {
    runnerCount: entries.length,
    pods,
    peakVUs: Math.round(peakVUs),
    totalVUsMax: Math.round(totalVUsMax),
    totalIterations,
    totalDropped,
    scenarios,
    thresholdsFailedByPod,
    thresholdsFailed: Array.from(failedSet),
    aggregationNotes,
  };
}

interface LogErrorRule {
  code: LogDiagnosticCode;
  severity: 'warning' | 'error';
  regex: RegExp;
  message: string;
  suggestion: string;
}

const LOG_ERROR_RULES: LogErrorRule[] = [
  {
    code: 'INSUFFICIENT_VUS',
    severity: 'warning',
    regex: /Insufficient VUs,\s*reached\s+\d+\s+active VUs/i,
    message: 'Runner reached maxVUs ceiling and dropped iterations (Insufficient VUs).',
    suggestion: 'Increase maxVUs or re-run with `k6ctl auto run` (higher --tolerance).',
  },
  {
    code: 'TOO_MANY_OPEN_FILES',
    severity: 'error',
    regex: /too many open files/i,
    message: 'File descriptor limit reached (too many open files).',
    suggestion: 'Reduce VUs per pod (increase parallelism / lower maxVUsPerPod) or raise container nofile ulimit.',
  },
  {
    code: 'EPHEMERAL_PORTS_EXHAUSTED',
    severity: 'error',
    regex: /cannot assign requested address/i,
    message: 'Ephemeral TCP port exhaustion (cannot assign requested address).',
    suggestion: 'Ensure HTTP connection reuse is enabled, reduce VUs per pod, or configure net.ipv4.ip_local_port_range via runner.securityContext.sysctls.',
  },
  {
    code: 'OOM_OR_MEMORY',
    severity: 'error',
    regex: /OOMKilled|fatal error:\s*runtime:\s*out of memory|JavaScript heap out of memory|out of memory/i,
    message: 'Runner encountered an out-of-memory condition.',
    suggestion: 'Increase runner memory limits, enable discardResponseBodies, or reduce maxVUsPerPod.',
  },
  {
    code: 'SCRIPT_EXCEPTION',
    severity: 'error',
    regex: /\b(?:ReferenceError|TypeError|SyntaxError|GoError):|Uncaught\s+\w*Error/i,
    message: 'Uncaught exception detected in k6 script execution.',
    suggestion: 'Inspect runner logs with `k6ctl logs` to locate and fix the script exception.',
  },
];

export function detectLogErrors(logs: string): LogDiagnostic[] {
  if (!logs) {
    return [];
  }

  const found = new Map<LogDiagnosticCode, LogDiagnostic>();
  const lines = logs.split(/\r?\n/);

  for (const rawLine of lines) {
    const clean = stripAnsi(rawLine).trim();
    if (!clean) continue;

    for (const rule of LOG_ERROR_RULES) {
      if (rule.regex.test(clean)) {
        const existing = found.get(rule.code);
        if (existing) {
          existing.occurrences += 1;
        } else {
          found.set(rule.code, {
            code: rule.code,
            severity: rule.severity,
            message: rule.message,
            suggestion: rule.suggestion,
            occurrences: 1,
            sampleLine: clean.length > 240 ? `${clean.slice(0, 237)}...` : clean,
          });
        }
      }
    }
  }

  return Array.from(found.values());
}
