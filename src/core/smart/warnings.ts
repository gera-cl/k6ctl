import { parseK8sCpuToMillis } from '../units';
import type { K6ThresholdEntry } from '../script/types';
import { getScenarioPeakTps, isArrivalRateExecutor } from './scenarios';
import type { ScriptWarning, SmartWarningContext } from './types';

const DEFAULT_HIGH_TPS_THRESHOLD = 50;
const COUNTER_METRICS = new Set([
  'http_reqs',
  'iterations',
  'dropped_iterations',
  'data_sent',
  'data_received',
]);

const COUNT_THRESHOLD_REGEX = /\bcount\s*(?:<=|>=|<|>|==|!=)/;
const RATE_THRESHOLD_REGEX = /\brate\s*(?:<=|>=|<|>|==|!=)\s*(\d+(?:\.\d+)?)/;

function getThresholdExpression(entry: K6ThresholdEntry): string {
  return typeof entry === 'string' ? entry : entry.threshold;
}

function isAbsoluteDistributedThreshold(metricName: string, expr: string): boolean {
  if (COUNT_THRESHOLD_REGEX.test(expr)) {
    return true;
  }
  const rateMatch = RATE_THRESHOLD_REGEX.exec(expr);
  if (rateMatch) {
    const baseMetric = metricName.split('{')[0].trim();
    const num = Number(rateMatch[1]);
    // Counter metrics (e.g. http_reqs: rate>100) or thresholds with rate >= 1 are absolute per-pod rates;
    // ratio metrics like http_req_failed: rate<0.01 are proportions and remain valid per pod.
    if (COUNTER_METRICS.has(baseMetric) || num >= 1) {
      return true;
    }
  }
  return false;
}

/**
 * Analyzes script options, scenarios, and sizing to produce §9.9 warnings,
 * filtered by `ignoreWarnings`.
 */
export function analyzeScriptWarnings(ctx: SmartWarningContext): ScriptWarning[] {
  const warnings: ScriptWarning[] = [];
  const { inspect, scenarios, parallelism, smartEnabled } = ctx;

  // 1. discardResponseBodies disabled
  if (inspect.discardResponseBodies !== true) {
    warnings.push({
      code: 'DISCARD_RESPONSE_BODIES_DISABLED',
      severity: 'warning',
      message: 'discardResponseBodies is not enabled; response bodies will consume extra memory per VU.',
      suggestion: 'Set `discardResponseBodies: true` in k6 options if response bodies are not needed.',
    });
  }

  // 2. `url` in systemTags when an external output (e.g. Prometheus) is configured
  if (
    ctx.hasExternalOutput &&
    Array.isArray(inspect.systemTags) &&
    inspect.systemTags.includes('url')
  ) {
    warnings.push({
      code: 'HIGH_CARDINALITY_URL_TAG',
      severity: 'warning',
      message:
        '`url` is enabled in systemTags with an external output configured, which can cause high metric cardinality.',
      suggestion: 'Group dynamic URLs using `{ tags: { name: "..." } }` or remove `url` from `systemTags`.',
    });
  }

  // 3 & 5. Distributed thresholds (count/rate absolute + abortOnFail)
  if (parallelism > 1 && inspect.thresholds && typeof inspect.thresholds === 'object') {
    for (const [metricName, entries] of Object.entries(inspect.thresholds)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const expr = getThresholdExpression(entry);
        if (isAbsoluteDistributedThreshold(metricName, expr)) {
          warnings.push({
            code: 'ABSOLUTE_THRESHOLD_DISTRIBUTED',
            severity: 'warning',
            message: `Threshold '${metricName}: ${expr}' uses an absolute count/rate and is evaluated independently per pod (${parallelism} pods).`,
            suggestion: 'Adjust the threshold per pod or evaluate aggregated counts externally.',
          });
        }
        if (typeof entry === 'object' && entry !== null && entry.abortOnFail === true) {
          warnings.push({
            code: 'ABORT_ON_FAIL_DISTRIBUTED',
            severity: 'warning',
            message: `Threshold '${metricName}: ${expr}' has abortOnFail: true with ${parallelism} pods; only the failing runner will abort, causing asymmetric load.`,
            suggestion: 'Disable abortOnFail for distributed runs or handle aborts externally.',
          });
        }
      }
    }
  }

  // 4. setup() / teardown() with parallelism > 1
  if (parallelism > 1 && (ctx.hasSetup || ctx.hasTeardown)) {
    const fns = [ctx.hasSetup ? 'setup()' : null, ctx.hasTeardown ? 'teardown()' : null]
      .filter(Boolean)
      .join(' and ');
    warnings.push({
      code: 'SETUP_TEARDOWN_DISTRIBUTED',
      severity: 'warning',
      message: `${fns} defined with parallelism=${parallelism}; in k6-operator each runner executes it independently.`,
      suggestion: 'Ensure setup/teardown logic is idempotent across pods or move one-time setup to a preRun hook.',
    });
  }

  // 6. open(...) without SharedArray
  if (ctx.usesOpenWithoutSharedArray) {
    warnings.push({
      code: 'OPEN_WITHOUT_SHARED_ARRAY',
      severity: 'warning',
      message: 'File read with open(...) detected without SharedArray; data will be duplicated in memory for every VU.',
      suggestion: 'Wrap loaded datasets in `new SharedArray(...)` from `k6/data` to share memory across VUs.',
    });
  }

  // 7. noConnectionReuse / noVUConnectionReuse with high TPS
  let totalPeakTps = 0;
  for (const scn of Object.values(scenarios)) {
    totalPeakTps += getScenarioPeakTps(scn) ?? 0;
  }
  const highTpsThreshold = ctx.highTpsThreshold ?? DEFAULT_HIGH_TPS_THRESHOLD;
  if (
    (inspect.noConnectionReuse === true || inspect.noVUConnectionReuse === true) &&
    totalPeakTps >= highTpsThreshold
  ) {
    warnings.push({
      code: 'NO_CONNECTION_REUSE_HIGH_TPS',
      severity: 'warning',
      message: `Connection reuse is disabled with high target throughput (${Math.round(totalPeakTps)} TPS), risking ephemeral port exhaustion.`,
      suggestion: 'Re-enable connection reuse or increase parallelism and configure ephemeral port ranges.',
    });
  }

  // 8. Arrival-rate scenarios with preAllocatedVUs === 0 or low/missing maxVUs when auto-sizing is disabled
  if (!smartEnabled) {
    for (const [name, scn] of Object.entries(scenarios)) {
      if (!isArrivalRateExecutor(scn.executor)) continue;
      const peakTps = getScenarioPeakTps(scn) ?? 0;

      if (scn.preAllocatedVUs === 0) {
        warnings.push({
          code: 'ARRIVAL_RATE_ZERO_PREALLOCATED_VUS',
          severity: 'warning',
          scenario: name,
          message: `Scenario "${name}" sets preAllocatedVUs: 0 (requires k6ctl auto).`,
          suggestion: 'Run with `k6ctl auto run` or configure preAllocatedVUs >= 1.',
        });
      } else {
        const pre = scn.preAllocatedVUs ?? 0;
        const max = scn.maxVUs ?? null;
        if (max === null || (peakTps > 0 && max < Math.ceil(peakTps)) || (pre > 0 && max <= pre)) {
          warnings.push({
            code: 'ARRIVAL_RATE_LOW_MAX_VUS',
            severity: 'warning',
            scenario: name,
            message: `Scenario "${name}" has ${max === null ? 'no maxVUs set' : `low maxVUs (${max}) relative to preAllocatedVUs (${pre}) or peak TPS (${peakTps.toFixed(1)}/s)`} without auto-sizing.`,
            suggestion: 'Use `k6ctl auto run` so k6ctl calculates maxVUs with degradation tolerance, or raise maxVUs manually.',
          });
        }
      }
    }
  }

  // 9. Burstable QoS high memory limit/request ratio (> 2x)
  if (
    ctx.podResources &&
    ctx.podResources.qos === 'burstable' &&
    ctx.podResources.memoryLimitToRequestRatio > 2
  ) {
    warnings.push({
      code: 'HIGH_MEMORY_LIMIT_REQUEST_RATIO',
      severity: 'warning',
      message: `Memory limit/request ratio is ${ctx.podResources.memoryLimitToRequestRatio.toFixed(1)}x (> 2x) in burstable QoS, increasing eviction/OOM risk under node pressure.`,
      suggestion: 'Consider setting `auto.qos: guaranteed` or reducing `--tolerance`.',
    });
  }

  // 10. CPU limit < request or CPU throttling risk
  const effectiveCpuReq = ctx.podResources?.requests.cpu ?? ctx.runnerResources?.requests?.cpu;
  const effectiveCpuLim = ctx.podResources?.limits.cpu ?? ctx.runnerResources?.limits?.cpu;
  if (effectiveCpuReq !== undefined && effectiveCpuLim !== undefined) {
    const reqMillis = parseK8sCpuToMillis(effectiveCpuReq);
    const limMillis = parseK8sCpuToMillis(effectiveCpuLim);
    if (limMillis < reqMillis) {
      warnings.push({
        code: 'CPU_LIMIT_BELOW_REQUEST',
        severity: 'warning',
        message: `Runner CPU limit (${effectiveCpuLim}) is lower than CPU request (${effectiveCpuReq}).`,
        suggestion: 'Ensure CPU limits are greater than or equal to CPU requests.',
      });
    } else if (
      ctx.vusPerPod !== undefined &&
      ctx.vusPerPod > 100 &&
      limMillis > 0 &&
      limMillis < 500
    ) {
      warnings.push({
        code: 'CPU_THROTTLING_RISK',
        severity: 'warning',
        message: `Low CPU limit (${effectiveCpuLim}) for ${ctx.vusPerPod} VUs/pod may cause CFS CPU throttling and inflate measured latencies.`,
        suggestion: 'Increase runner CPU limits or reduce maxVUsPerPod.',
      });
    }
  }

  // Apply ignoreWarnings filter (case-insensitive)
  const ignored = new Set((ctx.ignoreWarnings ?? []).map((code) => code.trim().toUpperCase()));
  if (ignored.size === 0) {
    return warnings;
  }
  return warnings.filter((w) => !ignored.has(w.code.toUpperCase()));
}
