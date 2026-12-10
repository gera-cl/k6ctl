import { describe, expect, test } from '@jest/globals';
import { buildEfficiencyReport } from '../../../src/core/smart/efficiency';
import { calculateSmartPlan } from '../../../src/core/smart/model';
import type { AggregatedRunMetrics } from '../../../src/core/script/types';

describe('smart efficiency & diagnosis (§9.8)', () => {
  function makeBasePlan() {
    return calculateSmartPlan({
      inspect: {
        discardResponseBodies: true,
        scenarios: {
          browse: {
            executor: 'constant-arrival-rate',
            rate: 300,
            timeUnit: '1s',
            duration: '5m',
            preAllocatedVUs: 1,
          },
          checkout: {
            executor: 'constant-arrival-rate',
            rate: 50,
            timeUnit: '1s',
            duration: '5m',
            preAllocatedVUs: 1,
          },
        },
      },
      smartEnabled: true,
      parallelism: 6,
      smartConfig: { safetyFactor: 1.2, tolerance: 3 },
      historyMeasurements: {
        browse: { avgSec: 1.2, p50Sec: 1.1, p95Sec: 1.8, source: 'calibrated' },
        checkout: { avgSec: 3.1, p50Sec: 3.0, p95Sec: 4.2, source: 'calibrated' },
      },
    });
  }

  test('diagnoses SUT degradation (reliable=true) when latency rises while generator pods have low CPU', () => {
    const plan = makeBasePlan();

    const aggregated: AggregatedRunMetrics = {
      runnerCount: 6,
      pods: ['r-1', 'r-2', 'r-3', 'r-4', 'r-5', 'r-6'],
      peakVUs: 980,
      totalVUsMax: 2250,
      totalIterations: 105000,
      totalDropped: 0,
      scenarios: {
        browse: {
          scenario: 'browse',
          iterations: 90000,
          rate: 300,
          dropped: 0,
          iter: { avgMs: 1366, medMs: 1300, p95Ms: 1900, p99Ms: 2100, maxMs: 2500 },
          estimatedVUs: 410,
          runnerCount: 6,
        },
        checkout: {
          scenario: 'checkout',
          iterations: 15000,
          rate: 50,
          dropped: 0,
          // Duration jumped from 3.1s baseline to 11.96s (3.86x) -> SUT degradation & near ceiling!
          iter: { avgMs: 11960, medMs: 11500, p95Ms: 13000, p99Ms: 14000, maxMs: 15000 },
          estimatedVUs: 598,
          runnerCount: 6,
        },
      },
      thresholdsFailedByPod: {},
      thresholdsFailed: [],
      aggregationNotes: [],
    };

    const report = buildEfficiencyReport({
      plan,
      aggregated,
      podMetrics: [
        {
          podName: 'r-1',
          peakCpuCores: 0.38,
          cpuLimitCores: 1,
          peakMemoryBytes: 520_000_000,
          memoryLimitBytes: 1_000_000_000,
        },
      ],
    });

    expect(report.globalPeakVUs).toBe(980);
    expect(report.globalPlannedMaxVUs).toBe(2250);
    expect(report.globalUtilizationPct).toBeCloseTo(43.6, 1);

    const browse = report.scenarios.find((s) => s.name === 'browse')!;
    const checkout = report.scenarios.find((s) => s.name === 'checkout')!;
    expect(browse.status).toBe('underutilized');
    expect(browse.recommendedMaxVUs).toBeLessThan(browse.plannedMaxVUs);
    expect(checkout.status).toBe('near_ceiling');
    expect(checkout.recommendedTolerance).toBeGreaterThan(plan.tolerance);

    expect(report.pods?.assessment).toBe('oversized');
    expect(report.diagnosis.category).toBe('sut_degradation');
    expect(report.diagnosis.reliable).toBe(true);
    expect(report.recommendations.length).toBeGreaterThanOrEqual(2);
  });

  test('diagnoses generator bottleneck (reliable=false) when pods hit high CPU or OOMKilled', () => {
    const plan = makeBasePlan();

    const aggregated: AggregatedRunMetrics = {
      runnerCount: 6,
      pods: ['r-1', 'r-2'],
      peakVUs: 1200,
      totalVUsMax: 2250,
      totalIterations: 50000,
      totalDropped: 120,
      scenarios: {
        browse: {
          scenario: 'browse',
          iterations: 45000,
          rate: 250,
          dropped: 120,
          iter: { avgMs: 2500, medMs: 2200, p95Ms: 4000, p99Ms: 5000, maxMs: 6000 },
          estimatedVUs: 625,
          runnerCount: 2,
        },
        checkout: {
          scenario: 'checkout',
          iterations: 5000,
          rate: 50,
          dropped: 0,
          iter: { avgMs: 3100, medMs: 3000, p95Ms: 4100, p99Ms: 4500, maxMs: 5000 },
          estimatedVUs: 155,
          runnerCount: 2,
        },
      },
      thresholdsFailedByPod: {},
      thresholdsFailed: [],
      aggregationNotes: [],
    };

    const report = buildEfficiencyReport({
      plan,
      aggregated,
      podMetrics: [
        {
          podName: 'r-1',
          peakCpuCores: 0.96,
          cpuLimitCores: 1,
          peakMemoryBytes: 950_000_000,
          memoryLimitBytes: 1_000_000_000,
        },
      ],
      oomPods: ['r-2'],
    });

    expect(report.diagnosis.category).toBe('generator_bottleneck');
    expect(report.diagnosis.reliable).toBe(false);
    expect(report.diagnosis.reasons.some((r) => r.includes('OOMKilled'))).toBe(true);
    expect(report.pods?.assessment).toBe('constrained');
    expect(report.recommendations.some((r) => /CPU/i.test(r))).toBe(true);
    expect(report.recommendations.some((r) => /memoria/i.test(r) && r.includes('auto.maxVUsPerPod'))).toBe(true);
  });

  test('diagnoses healthy run cleanly when no degradation, drops, or pod pressure occur', () => {
    const plan = makeBasePlan();
    const aggregated: AggregatedRunMetrics = {
      runnerCount: 6,
      pods: ['r-1'],
      peakVUs: 600,
      totalVUsMax: 2250,
      totalIterations: 100000,
      totalDropped: 0,
      scenarios: {
        browse: {
          scenario: 'browse',
          iterations: 85000,
          rate: 300,
          dropped: 0,
          iter: { avgMs: 1200, medMs: 1150, p95Ms: 1800, p99Ms: 2000, maxMs: 2200 },
          estimatedVUs: 360,
          runnerCount: 6,
        },
        checkout: {
          scenario: 'checkout',
          iterations: 15000,
          rate: 50,
          dropped: 0,
          iter: { avgMs: 3100, medMs: 3000, p95Ms: 4200, p99Ms: 4600, maxMs: 5000 },
          estimatedVUs: 155,
          runnerCount: 6,
        },
      },
      thresholdsFailedByPod: {},
      thresholdsFailed: [],
      aggregationNotes: [],
    };

    const report = buildEfficiencyReport({ plan, aggregated });
    expect(report.diagnosis.category).toBe('healthy');
    expect(report.diagnosis.reliable).toBe(true);
  });
});
