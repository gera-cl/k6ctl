import { describe, expect, jest, test } from '@jest/globals';
import { analyzeScript, calculateScenarioMetrics } from '../../src/utils/scenarioMetrics';
import type { K6InspectResult, K6ScenarioOptions } from '../../src/types/script.types';

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// Format normalized by k6 inspect / archive metadata.json
const constantArrivalRate = {
  exec: 'createPromise_test',
  executor: 'constant-arrival-rate',
  rate: 1,
  timeUnit: '5m0s',
  startTime: '5m0s',
  duration: '15m0s',
  preAllocatedVUs: 1,
  maxVUs: 2,
  gracefulStop: null,
  env: null,
  tags: null,
} as unknown as K6ScenarioOptions;

const rampingArrivalRate = {
  exec: 'reservation_test',
  executor: 'ramping-arrival-rate',
  startRate: 1,
  timeUnit: '1s',
  preAllocatedVUs: 20,
  maxVUs: 5000,
  stages: [
    { target: 20, duration: '10m0s' },
    { target: 20, duration: '5m0s' },
    { target: 0, duration: '5m0s' },
  ],
  startTime: null,
} as unknown as K6ScenarioOptions;

describe('scenarioMetrics', () => {
  describe('analyzeScript', () => {
    test('mixed script returns metrics for both scenarios without nulls', async () => {
      const inspectResult: K6InspectResult = {
        scenarios: {
          create_promise: constantArrivalRate,
          create_reservation_1: rampingArrivalRate,
        },
      };

      const metrics = await analyzeScript(inspectResult);

      expect(metrics).toHaveLength(2);
      expect(metrics).not.toContain(null);
      expect(metrics.map(m => m.name)).toEqual(['create_promise', 'create_reservation_1']);
    });

    test('skips unsupported executors', async () => {
      const inspectResult: K6InspectResult = {
        scenarios: {
          vus: { executor: 'constant-vus' },
          iterations: { executor: 'per-vu-iterations' },
          shared: { executor: 'shared-iterations' },
          ramping_vus: { executor: 'ramping-vus' },
          create_promise: constantArrivalRate,
        },
      };

      const metrics = await analyzeScript(inspectResult);

      expect(metrics).toHaveLength(1);
      expect(metrics[0].name).toBe('create_promise');
    });

    test('returns empty array when no scenario is supported', async () => {
      const metrics = await analyzeScript({ scenarios: { vus: { executor: 'constant-vus' } } });

      expect(metrics).toEqual([]);
    });

    test('returns empty array when inspectResult has no scenarios', async () => {
      const metrics = await analyzeScript({});

      expect(metrics).toEqual([]);
    });
  });

  describe('calculateScenarioMetrics', () => {
    test('constant-arrival-rate metrics', () => {
      const metrics = calculateScenarioMetrics('create_promise', constantArrivalRate, 30, 1.2);

      expect(metrics).not.toBeNull();
      expect(metrics!.peakTps).toBeCloseTo(1 / 300);
      expect(metrics!.totalIterations).toBeCloseTo(3);
      expect(metrics!.requiredMaxVUs).toBeCloseTo(0.1);
      expect(metrics!.recommendedMaxVUs).toBeCloseTo(0.12);
      expect(metrics!.stageMetrics).toHaveLength(1);
      expect(metrics!.stageMetrics[0]).toMatchObject({
        stageIndex: 1,
        duration: '15m0s',
        durationSeconds: 900,
      });
      expect(metrics!.stageMetrics[0].fromTps).toBeCloseTo(1 / 300);
      expect(metrics!.stageMetrics[0].toTps).toBeCloseTo(1 / 300);
      expect(metrics!.stageMetrics[0].avgTps).toBeCloseTo(1 / 300);
    });

    test('constant-arrival-rate uses default iteration duration and safety factor', () => {
      const metrics = calculateScenarioMetrics('create_promise', constantArrivalRate);

      expect(metrics!.recommendedMaxVUs).toBeCloseTo(0.12);
    });

    test('constant-arrival-rate without rate or duration returns null', () => {
      expect(calculateScenarioMetrics('a', { executor: 'constant-arrival-rate', duration: '1m' })).toBeNull();
      expect(calculateScenarioMetrics('b', { executor: 'constant-arrival-rate', rate: 10 })).toBeNull();
    });

    test('ramping-arrival-rate metrics', () => {
      const metrics = calculateScenarioMetrics('create_reservation_1', rampingArrivalRate, 30, 1.2);

      expect(metrics).not.toBeNull();
      expect(metrics!.peakTps).toBe(20);
      expect(metrics!.requiredMaxVUs).toBe(600);
      expect(metrics!.recommendedMaxVUs).toBeCloseTo(720);
      expect(metrics!.stageMetrics).toHaveLength(3);
      // (1+20)/2*600 + 20*300 + (20+0)/2*300
      expect(metrics!.totalIterations).toBeCloseTo(15300);
    });

    test('ramping-arrival-rate without stages returns null', () => {
      expect(calculateScenarioMetrics('a', { executor: 'ramping-arrival-rate', stages: [] })).toBeNull();
    });

    test.each(['constant-vus', 'ramping-vus', 'per-vu-iterations', 'shared-iterations', 'externally-controlled'])(
      'unsupported executor %s returns null',
      (executor) => {
        expect(calculateScenarioMetrics('s', { executor })).toBeNull();
      }
    );
  });
});
