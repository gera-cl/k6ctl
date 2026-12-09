import { parseDurationToSeconds } from '../units';
import type { K6ScenarioConfig } from '../script/types';
import type { ScenarioWindow, TimelineResult } from './types';

export const DEFAULT_GRACEFUL_STOP_SEC = 30;
export const DEFAULT_SETUP_TEARDOWN_TIMEOUT_SEC = 60;
const DEFAULT_ITERATIONS_MAX_DURATION_SEC = 600;
const MIN_WAIT_MARGIN_SEC = 60;

export function getScenarioWindow(name: string, scenario: K6ScenarioConfig): ScenarioWindow {
  const startSec = scenario.startTime ? parseDurationToSeconds(scenario.startTime) : 0;

  let activeDurSec = 0;
  let tailGraceSec = DEFAULT_GRACEFUL_STOP_SEC;

  const hasExplicitGracefulStop =
    scenario.gracefulStop !== null && scenario.gracefulStop !== undefined;
  const gracefulStopSec = hasExplicitGracefulStop
    ? parseDurationToSeconds(scenario.gracefulStop!)
    : DEFAULT_GRACEFUL_STOP_SEC;

  switch (scenario.executor) {
    case 'constant-arrival-rate':
    case 'constant-vus': {
      activeDurSec = scenario.duration ? parseDurationToSeconds(scenario.duration) : 0;
      tailGraceSec = gracefulStopSec;
      break;
    }

    case 'ramping-arrival-rate': {
      activeDurSec = (scenario.stages ?? []).reduce(
        (sum, stage) => sum + parseDurationToSeconds(stage.duration),
        0,
      );
      tailGraceSec = gracefulStopSec;
      break;
    }

    case 'ramping-vus': {
      const stages = scenario.stages ?? [];
      activeDurSec = stages.reduce(
        (sum, stage) => sum + parseDurationToSeconds(stage.duration),
        0,
      );
      const hasExplicitRampDown =
        scenario.gracefulRampDown !== null && scenario.gracefulRampDown !== undefined;
      const gracefulRampDownSec = hasExplicitRampDown
        ? parseDurationToSeconds(scenario.gracefulRampDown!)
        : DEFAULT_GRACEFUL_STOP_SEC;

      // Matches k6 behavior: if the last stage ramps down to 0, gracefulRampDown governs shutdown;
      // otherwise gracefulStop governs remaining active VUs.
      const lastStage = stages.length > 0 ? stages[stages.length - 1] : null;
      tailGraceSec = lastStage && lastStage.target === 0 ? gracefulRampDownSec : gracefulStopSec;
      break;
    }

    case 'per-vu-iterations':
    case 'shared-iterations': {
      activeDurSec = scenario.maxDuration
        ? parseDurationToSeconds(scenario.maxDuration)
        : DEFAULT_ITERATIONS_MAX_DURATION_SEC;
      tailGraceSec = gracefulStopSec;
      break;
    }

    case 'externally-controlled': {
      activeDurSec = scenario.duration ? parseDurationToSeconds(scenario.duration) : 0;
      tailGraceSec = hasExplicitGracefulStop ? gracefulStopSec : 0;
      break;
    }
  }

  const activeEndSec = roundSec(startSec + activeDurSec);
  const endSec = roundSec(activeEndSec + tailGraceSec);

  return {
    name,
    startSec: roundSec(startSec),
    activeEndSec,
    endSec,
  };
}

function roundSec(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export interface ComputeTimelineOptions {
  hasSetup?: boolean;
  hasTeardown?: boolean;
  setupTimeout?: string | null;
  teardownTimeout?: string | null;
  marginSec?: number;
}

interface SweepEvent {
  time: number;
  kind: -1 | 1; // -1 = end (processed before +1 = start at identical timestamps)
  deltaPre: number;
  deltaMax: number;
}

/**
 * Exact sweep-line over scenario windows `[startSec, endSec)` to calculate concurrent VU peaks,
 * total duration, and recommended `--wait` timeout (§9.5).
 */
export function computeTimeline(
  scenarios: Record<string, K6ScenarioConfig>,
  vusByScenario: Record<string, { preAllocatedVUs: number; maxVUs: number }>,
  opts: ComputeTimelineOptions = {},
): TimelineResult {
  const windows: ScenarioWindow[] = [];
  const events: SweepEvent[] = [];
  const pointChecks = new Map<number, { pre: number; max: number }>();

  for (const [name, scn] of Object.entries(scenarios)) {
    const win = getScenarioWindow(name, scn);
    windows.push(win);

    const vus = vusByScenario[name] ?? { preAllocatedVUs: 0, maxVUs: 0 };
    if (win.endSec > win.startSec) {
      events.push({
        time: win.startSec,
        kind: 1,
        deltaPre: vus.preAllocatedVUs,
        deltaMax: vus.maxVUs,
      });
      events.push({
        time: win.endSec,
        kind: -1,
        deltaPre: -vus.preAllocatedVUs,
        deltaMax: -vus.maxVUs,
      });
    } else {
      const existing = pointChecks.get(win.startSec) ?? { pre: 0, max: 0 };
      existing.pre += vus.preAllocatedVUs;
      existing.max += vus.maxVUs;
      pointChecks.set(win.startSec, existing);
    }
  }

  // Sort ascending by time; process END (-1) before START (+1) at equal timestamps
  events.sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time;
    return a.kind - b.kind;
  });

  let currentPre = 0;
  let currentMax = 0;
  let peakPreAllocatedVUs = 0;
  let peakMaxVUs = 0;

  // Group events at the same timestamp so simultaneous start/end transitions evaluate cleanly
  let idx = 0;
  while (idx < events.length) {
    const t = events[idx].time;
    while (idx < events.length && events[idx].time === t && events[idx].kind === -1) {
      currentPre += events[idx].deltaPre;
      currentMax += events[idx].deltaMax;
      idx++;
    }
    while (idx < events.length && events[idx].time === t && events[idx].kind === 1) {
      currentPre += events[idx].deltaPre;
      currentMax += events[idx].deltaMax;
      idx++;
    }

    const pt = pointChecks.get(t);
    const preAtT = currentPre + (pt?.pre ?? 0);
    const maxAtT = currentMax + (pt?.max ?? 0);
    if (preAtT > peakPreAllocatedVUs) peakPreAllocatedVUs = preAtT;
    if (maxAtT > peakMaxVUs) peakMaxVUs = maxAtT;
  }

  // Account for point-only scenarios at timestamps without interval events
  for (const pt of pointChecks.values()) {
    if (pt.pre > peakPreAllocatedVUs) peakPreAllocatedVUs = pt.pre;
    if (pt.max > peakMaxVUs) peakMaxVUs = pt.max;
  }

  const totalDurationSec =
    windows.length > 0 ? Math.max(...windows.map((w) => w.endSec)) : 0;

  const setupSec = opts.setupTimeout
    ? parseDurationToSeconds(opts.setupTimeout)
    : opts.hasSetup
      ? DEFAULT_SETUP_TEARDOWN_TIMEOUT_SEC
      : 0;

  const teardownSec = opts.teardownTimeout
    ? parseDurationToSeconds(opts.teardownTimeout)
    : opts.hasTeardown
      ? DEFAULT_SETUP_TEARDOWN_TIMEOUT_SEC
      : 0;

  const baseDuration = totalDurationSec + setupSec + teardownSec;
  const marginSec =
    opts.marginSec ?? Math.max(MIN_WAIT_MARGIN_SEC, Math.ceil(baseDuration * 0.1));

  const recommendedWaitTimeoutSec = Math.ceil(baseDuration + marginSec);

  return {
    peakMaxVUs,
    peakPreAllocatedVUs,
    totalDurationSec,
    recommendedWaitTimeoutSec,
    windows,
  };
}
