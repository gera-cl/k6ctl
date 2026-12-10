import { ValidationError } from '../errors';
import {
  formatBytesToK8sMemory,
  formatMillisToK8sCpu,
  parseDurationToSeconds,
  parseK8sCpuToMillis,
  parseK8sMemoryToBytes,
} from '../units';
import type { K6InspectResult, K6ScenarioConfig } from '../script/types';
import {
  cloneScenarios,
  getScenarioPeakTps,
  isArrivalRateExecutor,
  normalizeScenarios,
} from './scenarios';
import { computeTimeline, getScenarioWindow } from './timeline';
import type {
  DurationMeasurement,
  DurationSource,
  PodResourceSizing,
  ScenarioPlan,
  SmartPlan,
} from './types';
import { analyzeScriptWarnings } from './warnings';

const MIB = 1024 * 1024;

export interface SmartModelConfig {
  enabled?: boolean;
  iterationDuration?: string | number;
  safetyFactor?: number;
  tolerance?: number;
  memoryPerVU?: string | number;
  podBaseMemory?: string | number;
  maxVUsPerPod?: number;
  cpuTarget?: number;
  sizeResources?: boolean;
  qos?: 'burstable' | 'guaranteed';
  ignoreWarnings?: string[];
}

export interface CalculateSmartPlanInput {
  inspect: K6InspectResult;
  /** Pre-transformed scenarios (e.g. after --scale / --max-duration). Defaults to normalizeScenarios(inspect). */
  scenarios?: Record<string, K6ScenarioConfig>;
  smartConfig?: SmartModelConfig;
  /** Explicit flag override (--smart / --no-smart). Defaults to smartConfig.enabled ?? false. */
  smartEnabled?: boolean;
  /** 'auto' or fixed pod count (--parallelism N). Defaults to 'auto' when smartEnabled, else 1. */
  parallelism?: number | 'auto';
  /** Explicit duration overrides from --iteration-duration. */
  explicitDuration?: {
    global?: number;
    byScenario?: Record<string, number>;
  };
  /** Historical duration measurements (calibrated or learned) keyed by scenario name. */
  historyMeasurements?: Record<string, DurationMeasurement>;
  /** Optional resource hints derived from calibration or learned pod metrics. */
  podResourceHints?: {
    memoryBytesPerVU?: number;
    memorySource?: 'calibrated' | 'learned';
    cpuCoresPerIterPerSec?: number;
    cpuSource?: 'calibrated' | 'learned';
  };
  /** Configured runner resources used as fallback when sizing CPU or checking warnings. */
  runnerResources?: {
    requests?: { cpu?: string | number; memory?: string | number };
    limits?: { cpu?: string | number; memory?: string | number };
  };
  hasSetup?: boolean;
  hasTeardown?: boolean;
  usesOpenWithoutSharedArray?: boolean;
  hasExternalOutput?: boolean;
}

function roundUpToMultiple(value: number, step: number): number {
  const safeVal = Math.max(1, Math.ceil(value));
  return Math.max(step, Math.ceil(safeVal / step) * step);
}

function ceilToMiB(bytes: number): number {
  if (bytes <= 0) return MIB;
  return Math.ceil(bytes / MIB) * MIB;
}

function resolveScenarioDuration(
  scenarioName: string,
  estimatedDurationSec: number,
  explicitDuration?: { global?: number; byScenario?: Record<string, number> },
  historyMeasurements?: Record<string, DurationMeasurement>,
): DurationMeasurement {
  const explicitPerScenario = explicitDuration?.byScenario?.[scenarioName];
  if (explicitPerScenario !== undefined) {
    return {
      avgSec: explicitPerScenario,
      p50Sec: explicitPerScenario,
      p95Sec: explicitPerScenario,
      source: 'explicit',
    };
  }

  if (explicitDuration?.global !== undefined) {
    const d = explicitDuration.global;
    return {
      avgSec: d,
      p50Sec: d,
      p95Sec: d,
      source: 'explicit',
    };
  }

  const fromHistory = historyMeasurements?.[scenarioName];
  if (fromHistory && fromHistory.avgSec > 0) {
    return { ...fromHistory };
  }

  return {
    avgSec: estimatedDurationSec,
    p50Sec: estimatedDurationSec,
    p95Sec: estimatedDurationSec,
    source: 'estimated',
  };
}

function resolveOverallSource(plans: ScenarioPlan[]): DurationSource {
  const sources = plans
    .map((p) => p.durationMeasurement?.source)
    .filter((s): s is DurationSource => s !== undefined);

  if (sources.length === 0) {
    return 'estimated';
  }
  if (sources.includes('explicit')) return 'explicit';
  if (sources.includes('calibrated')) return 'calibrated';
  if (sources.includes('learned')) return 'learned';
  return 'estimated';
}

function computePeakConcurrentTps(scenarios: ScenarioPlan[]): number {
  interface TpsEvent {
    time: number;
    kind: -1 | 1;
    delta: number;
  }
  const events: TpsEvent[] = [];
  let pointPeak = 0;

  for (const s of scenarios) {
    if (!s.isArrivalRate || !s.peakTps || s.peakTps <= 0) continue;
    if (s.window.endSec > s.window.startSec) {
      events.push({ time: s.window.startSec, kind: 1, delta: s.peakTps });
      events.push({ time: s.window.endSec, kind: -1, delta: -s.peakTps });
    } else {
      pointPeak = Math.max(pointPeak, s.peakTps);
    }
  }

  events.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.kind - b.kind));

  let cur = 0;
  let peak = pointPeak;
  let i = 0;
  while (i < events.length) {
    const t = events[i].time;
    while (i < events.length && events[i].time === t && events[i].kind === -1) {
      cur += events[i].delta;
      i++;
    }
    while (i < events.length && events[i].time === t && events[i].kind === 1) {
      cur += events[i].delta;
      i++;
    }
    if (cur > peak) peak = cur;
  }
  return peak;
}

function buildPodResourceSizing(params: {
  qos: 'burstable' | 'guaranteed';
  parallelism: number;
  peakPreAllocatedVUs: number;
  peakMaxVUs: number;
  peakConcurrentTps: number;
  podBaseMemoryBytes: number;
  configMemoryPerVUBytes: number;
  cpuTarget: number;
  podResourceHints?: CalculateSmartPlanInput['podResourceHints'];
  runnerResources?: CalculateSmartPlanInput['runnerResources'];
}): PodResourceSizing {
  const {
    qos,
    parallelism,
    peakPreAllocatedVUs,
    peakMaxVUs,
    peakConcurrentTps,
    podBaseMemoryBytes,
    configMemoryPerVUBytes,
    cpuTarget,
    podResourceHints,
    runnerResources,
  } = params;

  const hasHintedMem =
    podResourceHints?.memoryBytesPerVU !== undefined && podResourceHints.memoryBytesPerVU > 0;
  const memoryPerVUBytes = hasHintedMem
    ? podResourceHints!.memoryBytesPerVU!
    : configMemoryPerVUBytes;
  const memoryPerVUSource: PodResourceSizing['memoryPerVUSource'] = hasHintedMem
    ? (podResourceHints!.memorySource ?? 'calibrated')
    : 'config';

  const preVUsPerPod = peakPreAllocatedVUs / parallelism;
  const maxVUsPerPod = peakMaxVUs / parallelism;

  const rawMemLimitBytes = ceilToMiB(podBaseMemoryBytes + maxVUsPerPod * memoryPerVUBytes);
  const rawMemReqBytes =
    qos === 'guaranteed'
      ? rawMemLimitBytes
      : ceilToMiB(podBaseMemoryBytes + preVUsPerPod * memoryPerVUBytes);

  const memoryLimitToRequestRatio =
    rawMemReqBytes > 0 ? Math.round((rawMemLimitBytes / rawMemReqBytes) * 100) / 100 : 1;

  let reqCpu: string | undefined;
  let limCpu: string | undefined;
  let cpuSource: PodResourceSizing['cpuSource'] = 'unset';

  if (
    podResourceHints?.cpuCoresPerIterPerSec !== undefined &&
    podResourceHints.cpuCoresPerIterPerSec > 0 &&
    peakConcurrentTps > 0
  ) {
    const tpsPerPod = peakConcurrentTps / parallelism;
    const neededCores = (tpsPerPod * podResourceHints.cpuCoresPerIterPerSec) / cpuTarget;
    const reqMillis = Math.max(100, Math.ceil((neededCores * 1000) / 50) * 50);
    reqCpu = formatMillisToK8sCpu(reqMillis);
    limCpu =
      qos === 'guaranteed'
        ? reqCpu
        : formatMillisToK8sCpu(Math.max(reqMillis, Math.ceil((reqMillis * 1.25) / 50) * 50));
    cpuSource = podResourceHints.cpuSource ?? 'calibrated';
  } else if (runnerResources?.requests?.cpu !== undefined || runnerResources?.limits?.cpu !== undefined) {
    const cfgReqMillis =
      runnerResources.requests?.cpu !== undefined
        ? parseK8sCpuToMillis(runnerResources.requests.cpu)
        : undefined;
    const cfgLimMillis =
      runnerResources.limits?.cpu !== undefined
        ? parseK8sCpuToMillis(runnerResources.limits.cpu)
        : undefined;

    if (qos === 'guaranteed') {
      const unified = Math.max(cfgReqMillis ?? 0, cfgLimMillis ?? 0);
      if (unified > 0) {
        reqCpu = formatMillisToK8sCpu(unified);
        limCpu = reqCpu;
      }
    } else {
      if (cfgReqMillis !== undefined) reqCpu = formatMillisToK8sCpu(cfgReqMillis);
      if (cfgLimMillis !== undefined) limCpu = formatMillisToK8sCpu(cfgLimMillis);
    }
    cpuSource = 'config';
  }

  return {
    qos,
    requests: {
      ...(reqCpu !== undefined ? { cpu: reqCpu } : {}),
      memory: formatBytesToK8sMemory(rawMemReqBytes),
    },
    limits: {
      ...(limCpu !== undefined ? { cpu: limCpu } : {}),
      memory: formatBytesToK8sMemory(rawMemLimitBytes),
    },
    memoryPerVUBytes,
    memoryPerVUSource,
    cpuSource,
    memoryLimitToRequestRatio,
  };
}

/**
 * Calculates the complete Smart v2 execution plan (§9.2–§9.6, §9.10).
 */
export function calculateSmartPlan(input: CalculateSmartPlanInput): SmartPlan {
  const cfg = input.smartConfig ?? {};
  const smartEnabled = input.smartEnabled ?? cfg.enabled ?? false;
  const safetyFactor = cfg.safetyFactor ?? 1.2;
  const tolerance = cfg.tolerance ?? 3;
  const maxVUsPerPod = cfg.maxVUsPerPod ?? 500;
  const estimatedDurationSec = parseDurationToSeconds(cfg.iterationDuration ?? '30s');
  const memoryPerVUBytes = parseK8sMemoryToBytes(cfg.memoryPerVU ?? '5Mi');
  const podBaseMemoryBytes = parseK8sMemoryToBytes(cfg.podBaseMemory ?? '128Mi');
  const cpuTarget = cfg.cpuTarget ?? 0.8;
  const sizeResources = cfg.sizeResources ?? false;
  const qos = cfg.qos ?? 'burstable';
  const ignoreWarnings = cfg.ignoreWarnings ?? [];

  if (!Number.isFinite(safetyFactor) || safetyFactor <= 0) {
    throw new ValidationError(`Invalid safetyFactor: ${safetyFactor}`);
  }
  if (!Number.isFinite(tolerance) || tolerance < 1) {
    throw new ValidationError(`Invalid tolerance: ${tolerance} (must be >= 1)`);
  }
  if (!Number.isInteger(maxVUsPerPod) || maxVUsPerPod <= 0) {
    throw new ValidationError(`Invalid maxVUsPerPod: ${maxVUsPerPod}`);
  }

  const baseScenarios = input.scenarios
    ? cloneScenarios(input.scenarios)
    : normalizeScenarios(input.inspect);

  // §9.10: `preAllocatedVUs: 0` on arrival-rate scenarios requires `k6ctl auto`
  if (!smartEnabled) {
    const zeroPreScenarios = Object.entries(baseScenarios)
      .filter(([, scn]) => isArrivalRateExecutor(scn.executor) && scn.preAllocatedVUs === 0)
      .map(([name]) => name);

    if (zeroPreScenarios.length > 0) {
      throw new ValidationError(
        `Scenario(s) ${zeroPreScenarios.map((s) => `"${s}"`).join(', ')} define preAllocatedVUs: 0, which require "k6ctl auto run" / "k6ctl auto plan".`,
        {
          hint: 'Run with `k6ctl auto run` (or preview with `k6ctl auto plan`), or set preAllocatedVUs >= 1 in the script.',
        },
      );
    }
  }

  // Step 1: Compute raw VUs for every executor (§9.2, §9.4)
  interface RawScenarioCalc {
    name: string;
    scenario: K6ScenarioConfig;
    isArrivalRate: boolean;
    peakTps: number | null;
    measurement: DurationMeasurement | null;
    rawPreAllocatedVUs: number;
    rawMaxVUs: number;
  }

  const rawCalcs: RawScenarioCalc[] = [];
  const rawVUsMap: Record<string, { preAllocatedVUs: number; maxVUs: number }> = {};

  for (const [name, scn] of Object.entries(baseScenarios)) {
    const arrivalRate = isArrivalRateExecutor(scn.executor);
    const peakTps = getScenarioPeakTps(scn);

    let measurement: DurationMeasurement | null = null;
    let rawPre = 0;
    let rawMax = 0;

    if (arrivalRate) {
      if (smartEnabled) {
        measurement = resolveScenarioDuration(
          name,
          estimatedDurationSec,
          input.explicitDuration,
          input.historyMeasurements,
        );
        const tps = peakTps ?? 0;
        if (tps <= 0) {
          rawPre = 1;
          rawMax = 1;
        } else if (measurement.source === 'estimated') {
          rawMax = Math.max(1, Math.ceil(tps * measurement.avgSec * safetyFactor));
          rawPre = Math.max(1, Math.ceil(rawMax / tolerance));
        } else {
          const steadyDur = Math.max(measurement.avgSec, measurement.p50Sec);
          rawPre = Math.max(1, Math.ceil(tps * steadyDur * safetyFactor));
          rawMax = Math.max(rawPre, Math.ceil(tps * measurement.p95Sec * tolerance));
        }
      } else {
        rawPre = Math.max(1, scn.preAllocatedVUs ?? 1);
        rawMax = Math.max(rawPre, scn.maxVUs ?? rawPre);
      }
    } else {
      switch (scn.executor) {
        case 'constant-vus':
        case 'per-vu-iterations':
        case 'shared-iterations': {
          const vus = Math.max(0, scn.vus ?? 1);
          rawPre = vus;
          rawMax = vus;
          break;
        }
        case 'ramping-vus': {
          const peak = Math.max(scn.startVUs ?? 0, ...(scn.stages ?? []).map((s) => s.target), 0);
          rawPre = peak;
          rawMax = peak;
          break;
        }
        case 'externally-controlled': {
          const maxVUs = Math.max(0, scn.maxVUs ?? scn.vus ?? 1);
          const pre = Math.max(0, scn.vus ?? maxVUs);
          rawPre = Math.min(pre, maxVUs);
          rawMax = maxVUs;
          break;
        }
      }
    }

    rawCalcs.push({
      name,
      scenario: scn,
      isArrivalRate: arrivalRate,
      peakTps,
      measurement,
      rawPreAllocatedVUs: rawPre,
      rawMaxVUs: rawMax,
    });
    rawVUsMap[name] = { preAllocatedVUs: rawPre, maxVUs: rawMax };
  }

  // Step 2: Initial timeline to determine auto parallelism
  const timelineOpts = {
    hasSetup: input.hasSetup,
    hasTeardown: input.hasTeardown,
    setupTimeout: input.inspect.setupTimeout,
    teardownTimeout: input.inspect.teardownTimeout,
  };
  const rawTimeline = computeTimeline(baseScenarios, rawVUsMap, timelineOpts);

  // Step 3: Determine parallelism (§9.6)
  let parallelism: number;
  let parallelismSource: 'auto' | 'fixed';

  if (typeof input.parallelism === 'number') {
    if (!Number.isInteger(input.parallelism) || input.parallelism < 1) {
      throw new ValidationError(
        `Invalid parallelism: ${input.parallelism} (must be a positive integer or "auto").`,
      );
    }
    parallelism = input.parallelism;
    parallelismSource = 'fixed';
  } else if (input.parallelism === 'auto' || (input.parallelism === undefined && smartEnabled)) {
    parallelism = Math.max(1, Math.ceil(rawTimeline.peakMaxVUs / maxVUsPerPod));
    parallelismSource = 'auto';
  } else {
    parallelism = 1;
    parallelismSource = 'fixed';
  }

  // Step 4: Round arrival-rate VUs to multiples of parallelism (min 1 VU/pod) and build modifiedScenarios
  const modifiedScenarios = cloneScenarios(baseScenarios);
  const finalVUsMap: Record<string, { preAllocatedVUs: number; maxVUs: number }> = {};
  const scenarioPlans: ScenarioPlan[] = [];

  for (const calc of rawCalcs) {
    let finalPre = calc.rawPreAllocatedVUs;
    let finalMax = calc.rawMaxVUs;
    let modified = false;

    if (smartEnabled && calc.isArrivalRate) {
      finalPre = roundUpToMultiple(calc.rawPreAllocatedVUs, parallelism);
      finalMax = Math.max(finalPre, roundUpToMultiple(calc.rawMaxVUs, parallelism));
      modifiedScenarios[calc.name].preAllocatedVUs = finalPre;
      modifiedScenarios[calc.name].maxVUs = finalMax;
      modified = true;
    }

    finalVUsMap[calc.name] = { preAllocatedVUs: finalPre, maxVUs: finalMax };

    scenarioPlans.push({
      name: calc.name,
      executor: calc.scenario.executor,
      isArrivalRate: calc.isArrivalRate,
      modified,
      peakTps: calc.peakTps,
      durationMeasurement: calc.measurement,
      rawPreAllocatedVUs: calc.rawPreAllocatedVUs,
      rawMaxVUs: calc.rawMaxVUs,
      preAllocatedVUs: finalPre,
      maxVUs: finalMax,
      window: getScenarioWindow(calc.name, modifiedScenarios[calc.name]),
    });
  }

  // Step 5: Recompute final timeline with rounded VUs
  const finalTimeline = computeTimeline(modifiedScenarios, finalVUsMap, timelineOpts);
  const vusPerPod = Math.ceil(finalTimeline.peakMaxVUs / parallelism);

  // Step 6: Optional pod resource sizing (§9.2, §9.6)
  const podResources = sizeResources
    ? buildPodResourceSizing({
        qos,
        parallelism,
        peakPreAllocatedVUs: finalTimeline.peakPreAllocatedVUs,
        peakMaxVUs: finalTimeline.peakMaxVUs,
        peakConcurrentTps: computePeakConcurrentTps(scenarioPlans),
        podBaseMemoryBytes,
        configMemoryPerVUBytes: memoryPerVUBytes,
        cpuTarget,
        podResourceHints: input.podResourceHints,
        runnerResources: input.runnerResources,
      })
    : null;

  // Step 7: Script & sizing warnings (§9.9)
  const warnings = analyzeScriptWarnings({
    inspect: input.inspect,
    scenarios: modifiedScenarios,
    parallelism,
    smartEnabled,
    hasSetup: input.hasSetup,
    hasTeardown: input.hasTeardown,
    usesOpenWithoutSharedArray: input.usesOpenWithoutSharedArray,
    hasExternalOutput: input.hasExternalOutput,
    podResources,
    runnerResources: input.runnerResources,
    vusPerPod,
    ignoreWarnings,
  });

  return {
    smartEnabled,
    source: resolveOverallSource(scenarioPlans),
    tolerance,
    safetyFactor,
    qos,
    scenarios: scenarioPlans,
    modifiedScenarios,
    peakConcurrentMaxVUs: finalTimeline.peakMaxVUs,
    peakConcurrentPreAllocatedVUs: finalTimeline.peakPreAllocatedVUs,
    parallelism,
    parallelismSource,
    vusPerPod,
    podResources,
    timeline: finalTimeline,
    warnings,
  };
}
