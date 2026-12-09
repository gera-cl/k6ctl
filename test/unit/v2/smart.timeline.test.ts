import { describe, expect, test } from '@jest/globals';
import {
  computeTimeline,
  DEFAULT_GRACEFUL_STOP_SEC,
  DEFAULT_SETUP_TEARDOWN_TIMEOUT_SEC,
  getScenarioWindow,
} from '../../../src/core/smart/timeline';
import type { K6ScenarioConfig } from '../../../src/core/script/types';

describe('smart timeline', () => {
  test('getScenarioWindow applies default 30s gracefulStop and executor durations', () => {
    const win = getScenarioWindow('api', {
      executor: 'constant-arrival-rate',
      rate: 10,
      duration: '2m',
    });
    expect(win).toEqual({
      name: 'api',
      startSec: 0,
      activeEndSec: 120,
      endSec: 120 + DEFAULT_GRACEFUL_STOP_SEC,
    });

    const custom = getScenarioWindow('delayed', {
      executor: 'ramping-arrival-rate',
      startTime: '1m',
      gracefulStop: '10s',
      stages: [
        { duration: '30s', target: 50 },
        { duration: '1m', target: 50 },
      ],
    });
    expect(custom).toEqual({
      name: 'delayed',
      startSec: 60,
      activeEndSec: 150,
      endSec: 160,
    });

    // ramping-vus ending at target 0 uses gracefulRampDown
    const rampDown = getScenarioWindow('rv', {
      executor: 'ramping-vus',
      stages: [
        { duration: '1m', target: 10 },
        { duration: '30s', target: 0 },
      ],
      gracefulStop: '20s',
      gracefulRampDown: '15s',
    });
    expect(rampDown).toEqual({
      name: 'rv',
      startSec: 0,
      activeEndSec: 90,
      endSec: 105,
    });
  });

  test('sequential scenarios do NOT sum VUs when startTime >= previous endSec', () => {
    const scenarios: Record<string, K6ScenarioConfig> = {
      first: { executor: 'constant-vus', vus: 100, duration: '1m', gracefulStop: '30s' }, // [0, 90)
      second: {
        executor: 'constant-vus',
        vus: 150,
        startTime: '90s',
        duration: '1m',
        gracefulStop: '30s',
      }, // [90, 180)
    };

    const timeline = computeTimeline(scenarios, {
      first: { preAllocatedVUs: 100, maxVUs: 100 },
      second: { preAllocatedVUs: 150, maxVUs: 150 },
    });

    expect(timeline.peakMaxVUs).toBe(150);
    expect(timeline.peakPreAllocatedVUs).toBe(150);
    expect(timeline.totalDurationSec).toBe(180);
  });

  test('overlapping scenarios (including overlap caused by 30s gracefulStop) sum VUs accurately', () => {
    // first: active 0..60s + 30s default gracefulStop = [0, 90)
    // second: starts at 60s -> overlaps during [60, 90)!
    const scenarios: Record<string, K6ScenarioConfig> = {
      first: { executor: 'constant-arrival-rate', rate: 10, duration: '1m' },
      second: { executor: 'constant-arrival-rate', rate: 20, startTime: '1m', duration: '1m' },
    };

    const timeline = computeTimeline(scenarios, {
      first: { preAllocatedVUs: 30, maxVUs: 100 },
      second: { preAllocatedVUs: 60, maxVUs: 200 },
    });

    expect(timeline.peakPreAllocatedVUs).toBe(90);
    expect(timeline.peakMaxVUs).toBe(300);
    expect(timeline.totalDurationSec).toBe(150);
  });

  test('includes setupTimeout and teardownTimeout (explicit or defaults) in recommendedWaitTimeoutSec', () => {
    const scenarios: Record<string, K6ScenarioConfig> = {
      api: { executor: 'constant-vus', vus: 10, duration: '2m', gracefulStop: '30s' }, // 150s
    };
    const vus = { api: { preAllocatedVUs: 10, maxVUs: 10 } };

    const base = computeTimeline(scenarios, vus, { marginSec: 60 });
    expect(base.totalDurationSec).toBe(150);
    expect(base.recommendedWaitTimeoutSec).toBe(150 + 60);

    const withDefaults = computeTimeline(scenarios, vus, {
      hasSetup: true,
      hasTeardown: true,
      marginSec: 60,
    });
    expect(withDefaults.recommendedWaitTimeoutSec).toBe(
      150 + DEFAULT_SETUP_TEARDOWN_TIMEOUT_SEC * 2 + 60,
    );

    const withExplicit = computeTimeline(scenarios, vus, {
      hasSetup: true,
      hasTeardown: true,
      setupTimeout: '2m',
      teardownTimeout: '30s',
      marginSec: 60,
    });
    expect(withExplicit.recommendedWaitTimeoutSec).toBe(150 + 120 + 30 + 60);
  });
});
