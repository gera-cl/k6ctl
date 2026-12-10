import { describe, expect, test } from '@jest/globals';
import { ValidationError } from '../../../src/core/errors';
import { calculateSmartPlan } from '../../../src/core/smart/model';
import type { K6InspectResult } from '../../../src/core/script/types';

describe('smart model (calculateSmartPlan)', () => {
  test('matches §9.2 & §9.11 Little Law formulas with calibrated measurements', () => {
    const inspect: K6InspectResult = {
      discardResponseBodies: true,
      scenarios: {
        browse: {
          executor: 'ramping-arrival-rate',
          startRate: 0,
          timeUnit: '1s',
          stages: [
            { duration: '2m', target: 300 },
            { duration: '10m', target: 300 },
          ],
          preAllocatedVUs: 1,
        },
        checkout: {
          executor: 'constant-arrival-rate',
          rate: 50,
          timeUnit: '1s',
          startTime: '2m',
          duration: '10m',
          preAllocatedVUs: 1,
        },
      },
    };

    const plan = calculateSmartPlan({
      inspect,
      smartEnabled: true,
      smartConfig: {
        safetyFactor: 1.2,
        tolerance: 3,
        maxVUsPerPod: 400,
      },
      historyMeasurements: {
        browse: { avgSec: 1.2, p50Sec: 1.1, p95Sec: 1.8, source: 'calibrated' },
        checkout: { avgSec: 3.1, p50Sec: 3.0, p95Sec: 4.2, source: 'calibrated' },
      },
    });

    expect(plan.source).toBe('calibrated');
    // browse: pre = ceil(300 * 1.2 * 1.2) = 432; max = ceil(300 * 1.8 * 3) = 1620
    // checkout: pre = ceil(50 * 3.1 * 1.2) = 186; max = ceil(50 * 4.2 * 3) = 630
    // peak = 1620 + 630 = 2250 -> ceil(2250 / 400) = 6 pods
    expect(plan.parallelism).toBe(6);
    expect(plan.parallelismSource).toBe('auto');
    expect(plan.peakConcurrentPreAllocatedVUs).toBe(618);
    expect(plan.peakConcurrentMaxVUs).toBe(2250);
    expect(plan.vusPerPod).toBe(375);

    const browse = plan.scenarios.find((s) => s.name === 'browse')!;
    const checkout = plan.scenarios.find((s) => s.name === 'checkout')!;
    expect(browse.preAllocatedVUs).toBe(432);
    expect(browse.maxVUs).toBe(1620);
    expect(checkout.preAllocatedVUs).toBe(186);
    expect(checkout.maxVUs).toBe(630);

    // modifiedScenarios ready for metadata.json injection
    expect(plan.modifiedScenarios.browse.preAllocatedVUs).toBe(432);
    expect(plan.modifiedScenarios.browse.maxVUs).toBe(1620);
    expect(plan.modifiedScenarios.checkout.preAllocatedVUs).toBe(186);
    expect(plan.modifiedScenarios.checkout.maxVUs).toBe(630);
  });

  test('estimated mode uses pessimistic iterationDuration without extra tolerance multiplier on maxVUs', () => {
    const inspect: K6InspectResult = {
      discardResponseBodies: true,
      scenarios: {
        api: {
          executor: 'constant-arrival-rate',
          rate: 10,
          timeUnit: '1s',
          duration: '5m',
          preAllocatedVUs: 1,
        },
      },
    };

    const plan = calculateSmartPlan({
      inspect,
      smartEnabled: true,
      smartConfig: {
        iterationDuration: '30s',
        safetyFactor: 1.2,
        tolerance: 3,
        maxVUsPerPod: 500,
      },
    });

    // maxVUs = ceil(10 * 30 * 1.2) = 360; preAllocatedVUs = ceil(360 / 3) = 120
    expect(plan.source).toBe('estimated');
    expect(plan.parallelism).toBe(1);
    expect(plan.scenarios[0].preAllocatedVUs).toBe(120);
    expect(plan.scenarios[0].maxVUs).toBe(360);
  });

  test('explicit --iteration-duration overrides history measurements and applies Little Law', () => {
    const inspect: K6InspectResult = {
      discardResponseBodies: true,
      scenarios: {
        api: {
          executor: 'constant-arrival-rate',
          rate: 20,
          timeUnit: '1s',
          duration: '2m',
          preAllocatedVUs: 1,
        },
      },
    };

    const plan = calculateSmartPlan({
      inspect,
      smartEnabled: true,
      smartConfig: { safetyFactor: 1.2, tolerance: 3, maxVUsPerPod: 500 },
      explicitDuration: { global: 2, byScenario: {} },
      historyMeasurements: {
        api: { avgSec: 5, p50Sec: 5, p95Sec: 8, source: 'calibrated' },
      },
    });

    // explicit D=2: pre = ceil(20 * 2 * 1.2) = 48; max = ceil(20 * 2 * 3) = 120
    expect(plan.source).toBe('explicit');
    expect(plan.scenarios[0].preAllocatedVUs).toBe(48);
    expect(plan.scenarios[0].maxVUs).toBe(120);
  });

  test('supports all 7 executors: modifies only arrival-rate and accounts for the other 5', () => {
    const inspect: K6InspectResult = {
      discardResponseBodies: true,
      scenarios: {
        car: {
          executor: 'constant-arrival-rate',
          rate: 10,
          timeUnit: '1s',
          duration: '1m',
          preAllocatedVUs: 1,
        },
        rar: {
          executor: 'ramping-arrival-rate',
          startRate: 5,
          timeUnit: '1s',
          stages: [{ duration: '1m', target: 15 }],
          preAllocatedVUs: 1,
        },
        cvus: { executor: 'constant-vus', vus: 20, duration: '1m' },
        rvus: {
          executor: 'ramping-vus',
          startVUs: 5,
          stages: [
            { duration: '30s', target: 30 },
            { duration: '30s', target: 10 },
          ],
        },
        pvi: { executor: 'per-vu-iterations', vus: 15, iterations: 10, maxDuration: '1m' },
        si: { executor: 'shared-iterations', vus: 25, iterations: 100, maxDuration: '1m' },
        ext: { executor: 'externally-controlled', vus: 10, maxVUs: 40, duration: '1m' },
      },
    };

    const plan = calculateSmartPlan({
      inspect,
      smartEnabled: true,
      parallelism: 4,
      explicitDuration: { global: 1, byScenario: {} },
      smartConfig: { safetyFactor: 1.2, tolerance: 3 },
    });

    const byName = new Map(plan.scenarios.map((s) => [s.name, s]));
    expect(byName.get('car')?.modified).toBe(true);
    expect(byName.get('rar')?.modified).toBe(true);
    expect(byName.get('cvus')?.modified).toBe(false);
    expect(byName.get('rvus')?.modified).toBe(false);
    expect(byName.get('pvi')?.modified).toBe(false);
    expect(byName.get('si')?.modified).toBe(false);
    expect(byName.get('ext')?.modified).toBe(false);

    // Non-arrival-rate VU accounting
    expect(byName.get('cvus')?.maxVUs).toBe(20);
    expect(byName.get('rvus')?.maxVUs).toBe(30);
    expect(byName.get('pvi')?.maxVUs).toBe(15);
    expect(byName.get('si')?.maxVUs).toBe(25);
    expect(byName.get('ext')?.maxVUs).toBe(40);

    // Non-arrival-rate scenarios untouched in modifiedScenarios
    expect(plan.modifiedScenarios.cvus.vus).toBe(20);
    expect(plan.modifiedScenarios.ext.maxVUs).toBe(40);
  });

  test('respects fixed --smart --parallelism N and rounds arrival-rate VUs to multiples of N (>= N)', () => {
    const inspect: K6InspectResult = {
      discardResponseBodies: true,
      scenarios: {
        tiny: {
          executor: 'constant-arrival-rate',
          rate: 1,
          timeUnit: '1s',
          duration: '1m',
          preAllocatedVUs: 0,
        },
        medium: {
          executor: 'constant-arrival-rate',
          rate: 10,
          timeUnit: '1s',
          duration: '1m',
          preAllocatedVUs: 0,
        },
      },
    };

    const plan = calculateSmartPlan({
      inspect,
      smartEnabled: true,
      parallelism: 4,
      explicitDuration: { global: 0.5, byScenario: {} },
      smartConfig: { safetyFactor: 1.2, tolerance: 3 },
    });

    expect(plan.parallelism).toBe(4);
    expect(plan.parallelismSource).toBe('fixed');

    for (const s of plan.scenarios) {
      expect(s.preAllocatedVUs % 4).toBe(0);
      expect(s.maxVUs % 4).toBe(0);
      expect(s.preAllocatedVUs).toBeGreaterThanOrEqual(4); // >= 1 VU/pod
      expect(s.maxVUs).toBeGreaterThanOrEqual(s.preAllocatedVUs);
    }
  });

  test('throws ValidationError when preAllocatedVUs === 0 and smart is disabled', () => {
    const inspect: K6InspectResult = {
      scenarios: {
        api: {
          executor: 'constant-arrival-rate',
          rate: 20,
          timeUnit: '1s',
          duration: '1m',
          preAllocatedVUs: 0,
        },
      },
    };

    expect(() =>
      calculateSmartPlan({
        inspect,
        smartEnabled: false,
      }),
    ).toThrow(ValidationError);

    expect(() =>
      calculateSmartPlan({
        inspect,
        smartEnabled: false,
      }),
    ).toThrow(/k6ctl auto/);
  });

  test('sizes pod resources for burstable vs guaranteed QoS and emits ratio warning when > 2x', () => {
    const inspect: K6InspectResult = {
      discardResponseBodies: true,
      scenarios: {
        api: {
          executor: 'constant-arrival-rate',
          rate: 100,
          timeUnit: '1s',
          duration: '5m',
          preAllocatedVUs: 1,
        },
      },
    };

    const burstable = calculateSmartPlan({
      inspect,
      smartEnabled: true,
      parallelism: 2,
      explicitDuration: { global: 1, byScenario: {} },
      smartConfig: {
        safetyFactor: 1.2,
        tolerance: 4,
        sizeResources: true,
        qos: 'burstable',
        podBaseMemory: '128Mi',
        memoryPerVU: '5Mi',
      },
      podResourceHints: {
        cpuCoresPerIterPerSec: 0.01,
        cpuSource: 'calibrated',
      },
    });

    // pre = ceil(100*1*1.2)=120 (60/pod) -> 128 + 300 = 428Mi
    // max = ceil(100*1*4)=400 (200/pod) -> 128 + 1000 = 1128Mi
    // ratio = 1128 / 428 = 2.64 > 2 -> warning!
    expect(burstable.podResources).not.toBeNull();
    expect(burstable.podResources!.qos).toBe('burstable');
    expect(burstable.podResources!.requests.memory).toBe('428Mi');
    expect(burstable.podResources!.limits.memory).toBe('1128Mi');
    expect(burstable.podResources!.memoryLimitToRequestRatio).toBeGreaterThan(2);
    expect(burstable.warnings.some((w) => w.code === 'HIGH_MEMORY_LIMIT_REQUEST_RATIO')).toBe(true);

    const guaranteed = calculateSmartPlan({
      inspect,
      smartEnabled: true,
      parallelism: 2,
      explicitDuration: { global: 1, byScenario: {} },
      smartConfig: {
        safetyFactor: 1.2,
        tolerance: 4,
        sizeResources: true,
        qos: 'guaranteed',
        podBaseMemory: '128Mi',
        memoryPerVU: '5Mi',
      },
      podResourceHints: {
        cpuCoresPerIterPerSec: 0.01,
        cpuSource: 'calibrated',
      },
    });

    expect(guaranteed.podResources!.qos).toBe('guaranteed');
    expect(guaranteed.podResources!.requests.memory).toBe('1128Mi');
    expect(guaranteed.podResources!.limits.memory).toBe('1128Mi');
    expect(guaranteed.podResources!.requests.cpu).toBe(guaranteed.podResources!.limits.cpu);
    expect(guaranteed.podResources!.memoryLimitToRequestRatio).toBe(1);
    expect(guaranteed.warnings.some((w) => w.code === 'HIGH_MEMORY_LIMIT_REQUEST_RATIO')).toBe(
      false,
    );
  });
});
