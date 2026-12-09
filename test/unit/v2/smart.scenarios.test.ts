import { describe, expect, test } from '@jest/globals';
import { ValidationError } from '../../../src/core/errors';
import { parseDurationToSeconds } from '../../../src/core/units';
import {
  applyMaxDurationToScenarios,
  applyScaleToScenarios,
  buildCalibrationScenarios,
  normalizeScenarios,
  parseIterationDurationFlag,
} from '../../../src/core/smart/scenarios';
import type { K6ScenarioConfig } from '../../../src/core/script/types';

describe('smart scenarios helpers', () => {
  describe('normalizeScenarios', () => {
    test('preserves declared scenarios without mutating input', () => {
      const input = {
        scenarios: {
          api: {
            executor: 'constant-arrival-rate' as const,
            rate: 100,
            timeUnit: '1s',
            duration: '5m',
            preAllocatedVUs: 10,
            maxVUs: 50,
          },
        },
      };
      const normalized = normalizeScenarios(input);
      expect(normalized.api.rate).toBe(100);
      normalized.api.rate = 999;
      expect(input.scenarios.api.rate).toBe(100);
    });

    test('normalizes root stages, duration, iterations, or bare defaults to `default`', () => {
      expect(
        normalizeScenarios({
          vus: 5,
          stages: [
            { duration: '1m', target: 20 },
            { duration: '1m', target: 0 },
          ],
        }),
      ).toEqual({
        default: {
          executor: 'ramping-vus',
          startVUs: 5,
          stages: [
            { duration: '1m', target: 20 },
            { duration: '1m', target: 0 },
          ],
        },
      });

      expect(normalizeScenarios({ vus: 10, duration: '2m' })).toEqual({
        default: {
          executor: 'constant-vus',
          vus: 10,
          duration: '2m',
        },
      });

      expect(normalizeScenarios({ vus: 4, iterations: 100 })).toEqual({
        default: {
          executor: 'shared-iterations',
          vus: 4,
          iterations: 100,
        },
      });

      expect(normalizeScenarios({})).toEqual({
        default: {
          executor: 'per-vu-iterations',
          vus: 1,
          iterations: 1,
        },
      });
    });
  });

  describe('applyScaleToScenarios', () => {
    test('scales positive values with max(1, round(v * factor)) and preserves 0', () => {
      const scenarios: Record<string, K6ScenarioConfig> = {
        ramp: {
          executor: 'ramping-arrival-rate',
          startRate: 0,
          timeUnit: '1s',
          preAllocatedVUs: 0, // marker for --smart must stay 0!
          stages: [
            { duration: '1m', target: 10 },
            { duration: '2m', target: 300 },
            { duration: '1m', target: 0 },
          ],
        },
        steady: {
          executor: 'constant-arrival-rate',
          rate: 5,
          timeUnit: '1s',
          duration: '2m',
          preAllocatedVUs: 4,
          maxVUs: 10,
        },
        vus: {
          executor: 'ramping-vus',
          startVUs: 0,
          stages: [
            { duration: '30s', target: 40 },
            { duration: '30s', target: 0 },
          ],
        },
      };

      const scaled = applyScaleToScenarios(scenarios, 0.05);
      expect(scaled.ramp.startRate).toBe(0);
      expect(scaled.ramp.preAllocatedVUs).toBe(0);
      expect(scaled.ramp.stages).toEqual([
        { duration: '1m', target: 1 }, // max(1, round(0.5))
        { duration: '2m', target: 15 },
        { duration: '1m', target: 0 }, // preserved 0
      ]);

      expect(scaled.steady.rate).toBe(1); // max(1, round(0.25))
      expect(scaled.steady.preAllocatedVUs).toBe(1);
      expect(scaled.steady.maxVUs).toBe(1);

      expect(scaled.vus.startVUs).toBe(0);
      expect(scaled.vus.stages).toEqual([
        { duration: '30s', target: 2 },
        { duration: '30s', target: 0 },
      ]);
    });

    test('rejects invalid scale factors', () => {
      expect(() => applyScaleToScenarios({}, 0)).toThrow(ValidationError);
      expect(() => applyScaleToScenarios({}, -1)).toThrow(ValidationError);
    });
  });

  describe('applyMaxDurationToScenarios', () => {
    test('caps constant duration and proportionally trims stages preserving ramp shape', () => {
      const scenarios: Record<string, K6ScenarioConfig> = {
        steady: {
          executor: 'constant-arrival-rate',
          rate: 50,
          duration: '10m',
          preAllocatedVUs: 10,
          maxVUs: 50,
        },
        ramp: {
          executor: 'ramping-arrival-rate',
          startRate: 0,
          stages: [
            { duration: '2m', target: 100 },
            { duration: '10m', target: 100 },
            { duration: '2m', target: 0 },
          ],
          preAllocatedVUs: 10,
          maxVUs: 100,
        },
        short: {
          executor: 'constant-vus',
          vus: 5,
          duration: '30s',
        },
      };

      const capped = applyMaxDurationToScenarios(scenarios, 140);
      expect(parseDurationToSeconds(capped.steady.duration!)).toBe(140);
      expect(parseDurationToSeconds(capped.short.duration!)).toBe(30); // untouched since shorter

      // Ramp stages (2m, 10m, 2m = 840s) scaled by 140/840 = 1/6 -> 20s, 100s, 20s
      expect(capped.ramp.stages).toHaveLength(3);
      expect(capped.ramp.stages!.map((s) => s.target)).toEqual([100, 100, 0]);
      const stageSecs = capped.ramp.stages!.map((s) => parseDurationToSeconds(s.duration));
      expect(stageSecs.reduce((a, b) => a + b, 0)).toBe(140);
      expect(stageSecs).toEqual([20, 100, 20]);
    });

    test('handles staggered startTime exceeding maxDurationSec gracefully', () => {
      const scenarios: Record<string, K6ScenarioConfig> = {
        a: { executor: 'constant-vus', vus: 5, duration: '10m' },
        b: { executor: 'constant-vus', vus: 5, startTime: '5m', duration: '5m' },
      };
      const capped = applyMaxDurationToScenarios(scenarios, 120);
      const bStart = parseDurationToSeconds(capped.b.startTime!);
      const bDur = parseDurationToSeconds(capped.b.duration!);
      expect(bStart).toBe(60);
      expect(bStart + bDur).toBeLessThanOrEqual(120);
    });
  });

  describe('buildCalibrationScenarios', () => {
    test('creates low-rate 60s calibration scenarios for all arrival-rate executors', () => {
      const scenarios: Record<string, K6ScenarioConfig> = {
        browse: {
          executor: 'ramping-arrival-rate',
          startRate: 0,
          timeUnit: '1s',
          exec: 'runBrowse',
          stages: [{ duration: '10m', target: 300 }],
          preAllocatedVUs: 0,
        },
        checkout: {
          executor: 'constant-arrival-rate',
          rate: 50,
          timeUnit: '1s',
          duration: '10m',
          startTime: '2m',
          preAllocatedVUs: 1,
        },
        background: {
          executor: 'constant-vus',
          vus: 10,
          duration: '10m',
        },
      };

      const calib = buildCalibrationScenarios(scenarios);
      expect(Object.keys(calib)).toEqual(['browse', 'checkout']);
      expect(calib.browse.executor).toBe('constant-arrival-rate');
      expect(calib.browse.rate).toBe(15); // 5% of 300
      expect(calib.browse.duration).toBe('1m');
      expect(calib.browse.exec).toBe('runBrowse');
      expect(calib.browse.preAllocatedVUs).toBeGreaterThanOrEqual(2);
      expect(calib.browse.maxVUs).toBeGreaterThanOrEqual(calib.browse.preAllocatedVUs!);

      expect(calib.checkout.rate).toBe(3); // round(50 * 0.05) = 3
      expect(calib.checkout.startTime).toBeUndefined();
    });

    test('supports explicit --rate and --durationSec overrides and rejects non-arrival-rate scripts', () => {
      const scenarios: Record<string, K6ScenarioConfig> = {
        api: {
          executor: 'constant-arrival-rate',
          rate: 200,
          timeUnit: '1s',
          duration: '5m',
          preAllocatedVUs: 1,
        },
      };
      const calib = buildCalibrationScenarios(scenarios, { rate: 10, durationSec: 45 });
      expect(calib.api.rate).toBe(10);
      expect(calib.api.duration).toBe('45s');

      expect(() =>
        buildCalibrationScenarios({
          v: { executor: 'constant-vus', vus: 5, duration: '1m' },
        }),
      ).toThrow(ValidationError);
    });
  });

  describe('parseIterationDurationFlag', () => {
    test('parses global and per-scenario durations', () => {
      expect(parseIterationDurationFlag(undefined)).toEqual({ byScenario: {} });
      expect(parseIterationDurationFlag('2s')).toEqual({ global: 2, byScenario: {} });
      expect(parseIterationDurationFlag('browse=1.5s,checkout=3s')).toEqual({
        byScenario: { browse: 1.5, checkout: 3 },
      });
      expect(parseIterationDurationFlag('500ms,checkout=2m')).toEqual({
        global: 0.5,
        byScenario: { checkout: 120 },
      });
    });

    test('rejects malformed or non-positive entries', () => {
      expect(() => parseIterationDurationFlag('browse=')).toThrow(ValidationError);
      expect(() => parseIterationDurationFlag('=2s')).toThrow(ValidationError);
      expect(() => parseIterationDurationFlag('0s')).toThrow(ValidationError);
      expect(() => parseIterationDurationFlag('browse=1s,')).toThrow(ValidationError);
    });
  });
});
