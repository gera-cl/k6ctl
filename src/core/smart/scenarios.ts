import { ValidationError } from '../errors';
import { formatDuration, parseDurationToSeconds } from '../units';
import type { K6InspectResult, K6ScenarioConfig, K6Stage } from '../script/types';

export function isArrivalRateExecutor(executor: string): boolean {
  return executor === 'constant-arrival-rate' || executor === 'ramping-arrival-rate';
}

export function cloneScenario(scenario: K6ScenarioConfig): K6ScenarioConfig {
  return {
    ...scenario,
    stages: scenario.stages ? scenario.stages.map((s) => ({ ...s })) : scenario.stages,
    env: scenario.env ? { ...scenario.env } : scenario.env,
    tags: scenario.tags ? { ...scenario.tags } : scenario.tags,
  };
}

export function cloneScenarios(
  scenarios: Record<string, K6ScenarioConfig>,
): Record<string, K6ScenarioConfig> {
  const out: Record<string, K6ScenarioConfig> = {};
  for (const [name, scn] of Object.entries(scenarios)) {
    out[name] = cloneScenario(scn);
  }
  return out;
}

/**
 * Computes peak TPS (iterations/second) for an arrival-rate scenario.
 * Returns null for non-arrival-rate executors.
 */
export function getScenarioPeakTps(scenario: K6ScenarioConfig): number | null {
  if (!isArrivalRateExecutor(scenario.executor)) {
    return null;
  }

  const timeUnitSec = scenario.timeUnit ? parseDurationToSeconds(scenario.timeUnit) : 1;
  if (timeUnitSec <= 0) {
    throw new ValidationError(`Invalid scenario timeUnit: "${scenario.timeUnit}" (must be > 0).`);
  }

  if (scenario.executor === 'constant-arrival-rate') {
    const rate = scenario.rate ?? 0;
    return rate / timeUnitSec;
  }

  const stageTargets = (scenario.stages ?? []).map((s) => s.target);
  const peakRate = Math.max(scenario.startRate ?? 0, ...stageTargets, 0);
  return peakRate / timeUnitSec;
}

/**
 * Normalizes scripts without `options.scenarios` into a single `default` scenario (§9.4, §9.5).
 */
export function normalizeScenarios(inspect: K6InspectResult): Record<string, K6ScenarioConfig> {
  if (inspect.scenarios && Object.keys(inspect.scenarios).length > 0) {
    return cloneScenarios(inspect.scenarios);
  }

  if (inspect.stages && inspect.stages.length > 0) {
    return {
      default: {
        executor: 'ramping-vus',
        startVUs: inspect.vus ?? 1,
        stages: inspect.stages.map((s) => ({ ...s })),
      },
    };
  }

  if (inspect.duration) {
    return {
      default: {
        executor: 'constant-vus',
        vus: inspect.vus ?? 1,
        duration: inspect.duration,
      },
    };
  }

  if (inspect.iterations != null && inspect.iterations > 0) {
    return {
      default: {
        executor: 'shared-iterations',
        vus: inspect.vus ?? 1,
        iterations: inspect.iterations,
      },
    };
  }

  return {
    default: {
      executor: 'per-vu-iterations',
      vus: inspect.vus ?? 1,
      iterations: 1,
    },
  };
}

function scalePositive(value: number, factor: number): number {
  if (value <= 0) {
    return 0;
  }
  return Math.max(1, Math.round(value * factor));
}

/**
 * Multiplies rates, stage targets, and VUs across all scenarios (§9.10).
 * Values > 0 become `max(1, round(v * factor))`; values === 0 are preserved as 0.
 */
export function applyScaleToScenarios(
  scenarios: Record<string, K6ScenarioConfig>,
  factor: number,
): Record<string, K6ScenarioConfig> {
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new ValidationError(`Invalid scale factor: ${factor} (must be a positive number).`);
  }

  const result: Record<string, K6ScenarioConfig> = {};

  for (const [name, original] of Object.entries(scenarios)) {
    const scn = cloneScenario(original);

    switch (scn.executor) {
      case 'constant-arrival-rate': {
        if (typeof scn.rate === 'number') {
          scn.rate = scalePositive(scn.rate, factor);
        }
        if (typeof scn.preAllocatedVUs === 'number') {
          scn.preAllocatedVUs = scalePositive(scn.preAllocatedVUs, factor);
        }
        if (typeof scn.maxVUs === 'number') {
          scn.maxVUs = scalePositive(scn.maxVUs, factor);
          if (typeof scn.preAllocatedVUs === 'number' && scn.maxVUs < scn.preAllocatedVUs) {
            scn.maxVUs = scn.preAllocatedVUs;
          }
        }
        break;
      }

      case 'ramping-arrival-rate': {
        if (typeof scn.startRate === 'number') {
          scn.startRate = scalePositive(scn.startRate, factor);
        }
        if (Array.isArray(scn.stages)) {
          scn.stages = scn.stages.map((stage) => ({
            ...stage,
            target: scalePositive(stage.target, factor),
          }));
        }
        if (typeof scn.preAllocatedVUs === 'number') {
          scn.preAllocatedVUs = scalePositive(scn.preAllocatedVUs, factor);
        }
        if (typeof scn.maxVUs === 'number') {
          scn.maxVUs = scalePositive(scn.maxVUs, factor);
          if (typeof scn.preAllocatedVUs === 'number' && scn.maxVUs < scn.preAllocatedVUs) {
            scn.maxVUs = scn.preAllocatedVUs;
          }
        }
        break;
      }

      case 'constant-vus':
      case 'per-vu-iterations':
      case 'shared-iterations': {
        if (typeof scn.vus === 'number') {
          scn.vus = scalePositive(scn.vus, factor);
        }
        break;
      }

      case 'ramping-vus': {
        if (typeof scn.startVUs === 'number') {
          scn.startVUs = scalePositive(scn.startVUs, factor);
        }
        if (Array.isArray(scn.stages)) {
          scn.stages = scn.stages.map((stage) => ({
            ...stage,
            target: scalePositive(stage.target, factor),
          }));
        }
        break;
      }

      case 'externally-controlled': {
        if (typeof scn.vus === 'number') {
          scn.vus = scalePositive(scn.vus, factor);
        }
        if (typeof scn.maxVUs === 'number') {
          scn.maxVUs = scalePositive(scn.maxVUs, factor);
          if (typeof scn.vus === 'number' && scn.maxVUs < scn.vus) {
            scn.maxVUs = scn.vus;
          }
        }
        break;
      }
    }

    result[name] = scn;
  }

  return result;
}

function getScenarioActiveDurationSec(scn: K6ScenarioConfig): number {
  switch (scn.executor) {
    case 'constant-arrival-rate':
    case 'constant-vus':
    case 'externally-controlled':
      return scn.duration ? parseDurationToSeconds(scn.duration) : 0;
    case 'ramping-arrival-rate':
    case 'ramping-vus':
      return (scn.stages ?? []).reduce(
        (sum, stage) => sum + parseDurationToSeconds(stage.duration),
        0,
      );
    case 'per-vu-iterations':
    case 'shared-iterations':
      return scn.maxDuration ? parseDurationToSeconds(scn.maxDuration) : 600;
  }
}

/**
 * Proportionally scales stage durations to fit within `allowedSec`, preserving ramp shape and targets.
 */
function scaleStagesToMaxDuration(stages: K6Stage[], allowedSec: number): K6Stage[] {
  const durations = stages.map((s) => parseDurationToSeconds(s.duration));
  const totalSec = durations.reduce((a, b) => a + b, 0);
  if (totalSec <= allowedSec || totalSec <= 0) {
    return stages.map((s) => ({ ...s }));
  }

  const nonZeroIndices = durations
    .map((d, idx) => (d > 0 ? idx : -1))
    .filter((idx) => idx >= 0);

  if (nonZeroIndices.length === 0) {
    return stages.map((s) => ({ ...s }));
  }

  const ratio = allowedSec / totalSec;
  const useWholeSeconds = allowedSec >= nonZeroIndices.length * 2;
  const step = useWholeSeconds ? 1 : 0.1;

  const scaled = durations.map((d) => {
    if (d <= 0) return 0;
    const raw = d * ratio;
    return Math.max(step, Math.round(raw / step) * step);
  });

  // Rebalance rounding drift against the longest stage so total matches allowedSec
  const scaledSum = scaled.reduce((a, b) => a + b, 0);
  const diff = Math.round((allowedSec - scaledSum) * 1000) / 1000;
  if (Math.abs(diff) > 1e-6) {
    let longestIdx = nonZeroIndices[0];
    for (const idx of nonZeroIndices) {
      if (scaled[idx] > scaled[longestIdx]) {
        longestIdx = idx;
      }
    }
    if (scaled[longestIdx] + diff >= step) {
      scaled[longestIdx] = Math.round((scaled[longestIdx] + diff) * 1000) / 1000;
    }
  }

  return stages.map((stage, idx) => ({
    ...stage,
    duration: formatDuration(Math.max(0, scaled[idx])),
  }));
}

/**
 * Caps scenario durations and proportionally trims ramping stages to fit within `maxDurationSec` (§9.10).
 */
export function applyMaxDurationToScenarios(
  scenarios: Record<string, K6ScenarioConfig>,
  maxDurationSec: number,
): Record<string, K6ScenarioConfig> {
  if (!Number.isFinite(maxDurationSec) || maxDurationSec <= 0) {
    throw new ValidationError(`Invalid maxDurationSec: ${maxDurationSec} (must be > 0).`);
  }

  // Compute overall active end so staggered startTimes past maxDurationSec can be compressed proportionally
  let originalMaxActiveEnd = 0;
  for (const scn of Object.values(scenarios)) {
    const startSec = scn.startTime ? parseDurationToSeconds(scn.startTime) : 0;
    const activeSec = getScenarioActiveDurationSec(scn);
    originalMaxActiveEnd = Math.max(originalMaxActiveEnd, startSec + activeSec);
  }

  const result: Record<string, K6ScenarioConfig> = {};

  for (const [name, original] of Object.entries(scenarios)) {
    const scn = cloneScenario(original);
    let startSec = scn.startTime ? parseDurationToSeconds(scn.startTime) : 0;

    if (startSec >= maxDurationSec) {
      if (originalMaxActiveEnd > 0) {
        startSec = Math.floor((startSec * maxDurationSec) / originalMaxActiveEnd);
        if (startSec >= maxDurationSec) {
          startSec = 0;
        }
      } else {
        startSec = 0;
      }
      scn.startTime = formatDuration(startSec);
    }

    const allowedSec = Math.max(1, maxDurationSec - startSec);

    switch (scn.executor) {
      case 'constant-arrival-rate':
      case 'constant-vus':
      case 'externally-controlled': {
        const durSec = scn.duration ? parseDurationToSeconds(scn.duration) : 0;
        if (durSec > allowedSec) {
          scn.duration = formatDuration(allowedSec);
        }
        break;
      }

      case 'ramping-arrival-rate':
      case 'ramping-vus': {
        if (Array.isArray(scn.stages) && scn.stages.length > 0) {
          scn.stages = scaleStagesToMaxDuration(scn.stages, allowedSec);
        }
        break;
      }

      case 'per-vu-iterations':
      case 'shared-iterations': {
        const curMax = scn.maxDuration ? parseDurationToSeconds(scn.maxDuration) : 600;
        if (curMax > allowedSec) {
          scn.maxDuration = formatDuration(allowedSec);
        }
        break;
      }
    }

    result[name] = scn;
  }

  return result;
}

export interface BuildCalibrationOptions {
  fraction?: number;
  rate?: number;
  durationSec?: number;
}

/**
 * Generates low-rate single-pod calibration scenarios for all arrival-rate scenarios (§9.8).
 */
export function buildCalibrationScenarios(
  scenarios: Record<string, K6ScenarioConfig>,
  opts: BuildCalibrationOptions = {},
): Record<string, K6ScenarioConfig> {
  const fraction = opts.fraction ?? 0.05;
  const durationSec = opts.durationSec ?? 60;

  if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
    throw new ValidationError(`Invalid calibration fraction: ${fraction} (must be in (0, 1]).`);
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new ValidationError(`Invalid calibration durationSec: ${durationSec} (must be > 0).`);
  }
  if (opts.rate !== undefined && (!Number.isFinite(opts.rate) || opts.rate <= 0)) {
    throw new ValidationError(`Invalid calibration rate: ${opts.rate} (must be > 0).`);
  }

  const out: Record<string, K6ScenarioConfig> = {};

  for (const [name, scn] of Object.entries(scenarios)) {
    if (!isArrivalRateExecutor(scn.executor)) {
      continue;
    }

    const peakTps = getScenarioPeakTps(scn) ?? 0;
    const targetRate =
      opts.rate !== undefined
        ? Math.max(1, Math.round(opts.rate))
        : Math.max(1, Math.round(peakTps * fraction));

    // Reasonable VU bounds for a single calibration pod
    const preAllocatedVUs = Math.max(2, Math.min(50, Math.ceil(targetRate * 2)));
    const maxVUs = Math.max(preAllocatedVUs, Math.min(200, Math.max(10, Math.ceil(targetRate * 10))));

    const calibScn: K6ScenarioConfig = {
      executor: 'constant-arrival-rate',
      rate: targetRate,
      timeUnit: '1s',
      duration: formatDuration(durationSec),
      preAllocatedVUs,
      maxVUs,
    };

    if (scn.exec) calibScn.exec = scn.exec;
    if (scn.env) calibScn.env = { ...scn.env };
    if (scn.tags) calibScn.tags = { ...scn.tags };
    if (scn.gracefulStop) calibScn.gracefulStop = scn.gracefulStop;

    out[name] = calibScn;
  }

  if (Object.keys(out).length === 0) {
    throw new ValidationError(
      'Calibration requires at least one arrival-rate scenario (constant-arrival-rate or ramping-arrival-rate).',
    );
  }

  return out;
}

export interface ParsedIterationDurationFlag {
  global?: number;
  byScenario: Record<string, number>;
}

/**
 * Parses `--iteration-duration` values such as `"2s"` or `"browse=1.5s,checkout=3s"`.
 */
export function parseIterationDurationFlag(raw?: string): ParsedIterationDurationFlag {
  const result: ParsedIterationDurationFlag = { byScenario: {} };
  if (!raw || raw.trim().length === 0) {
    return result;
  }

  const parts = raw.split(',').map((p) => p.trim());
  for (const part of parts) {
    if (!part) {
      throw new ValidationError(`Invalid --iteration-duration value: "${raw}" (empty segment).`, {
        hint: 'Use a global duration like "2s" or per-scenario entries like "browse=1.5s,checkout=3s".',
      });
    }

    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) {
      const sec = parseDurationToSeconds(part);
      if (sec <= 0) {
        throw new ValidationError(`Invalid --iteration-duration "${part}" (must be > 0).`);
      }
      result.global = sec;
    } else {
      const scnName = part.slice(0, eqIdx).trim();
      const durStr = part.slice(eqIdx + 1).trim();
      if (!scnName || !durStr) {
        throw new ValidationError(
          `Invalid --iteration-duration entry "${part}" (expected "<scenario>=<duration>").`,
        );
      }
      const sec = parseDurationToSeconds(durStr);
      if (sec <= 0) {
        throw new ValidationError(
          `Invalid --iteration-duration for scenario "${scnName}": "${durStr}" (must be > 0).`,
        );
      }
      result.byScenario[scnName] = sec;
    }
  }

  return result;
}
