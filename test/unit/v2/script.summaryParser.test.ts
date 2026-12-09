import { describe, expect, test } from '@jest/globals';
import {
  aggregateRunnerSummaries,
  detectLogErrors,
  parseRunnerSummaryFromLogs,
} from '../../../src/core/script/summaryParser';
import type { K6RunnerSummaryPayload } from '../../../src/core/script/types';

describe('script summaryParser', () => {
  describe('parseRunnerSummaryFromLogs', () => {
    test('parses K6CTL_SUMMARY from logs with k8s timestamps, pod prefix, and ANSI colors', () => {
      const payload: K6RunnerSummaryPayload = {
        v: 1,
        vus: { min: 1, max: 45, value: 0 },
        vus_max: { min: 60, max: 60, value: 60 },
        scenarios: {
          browse: {
            iter: { avg: 1200.5, med: 1100, p95: 1850.2, p99: 2100.4, max: 2500 },
            iterations: 500,
            rate: 25.5,
            dropped: 0,
          },
        },
      };

      const logs = [
        '2026-12-09T10:00:00.123456789Z time="2026-12-09T10:00:00Z" level=info msg="starting test"',
        '2026-12-09T10:01:00.000000000Z \x1b[32m[runner-1] K6CTL_SUMMARY ' + JSON.stringify(payload) + '\x1b[0m',
      ].join('\r\n');

      const parsed = parseRunnerSummaryFromLogs(logs);
      expect(parsed).toEqual(payload);
    });

    test('returns null when no valid K6CTL_SUMMARY line exists', () => {
      expect(parseRunnerSummaryFromLogs('')).toBeNull();
      expect(parseRunnerSummaryFromLogs('K6CTL_SUMMARY {not-valid-json')).toBeNull();
      expect(parseRunnerSummaryFromLogs('K6CTL_SUMMARY {"v":2,"scenarios":{}}')).toBeNull();
    });

    test('returns the last valid payload if multiple summaries appear in logs', () => {
      const p1: K6RunnerSummaryPayload = {
        v: 1,
        vus: { max: 10 },
        vus_max: { max: 20 },
        scenarios: { a: { iter: null, iterations: 10, rate: 1, dropped: 0 } },
      };
      const p2: K6RunnerSummaryPayload = {
        v: 1,
        vus: { max: 25 },
        vus_max: { max: 50 },
        scenarios: { a: { iter: null, iterations: 99, rate: 5, dropped: 2 } },
        thresholdsFailed: ['http_req_duration: p(95)<500'],
      };
      const logs = `K6CTL_SUMMARY ${JSON.stringify(p1)}\nK6CTL_SUMMARY ${JSON.stringify(p2)}\n`;
      expect(parseRunnerSummaryFromLogs(logs)).toEqual(p2);
    });
  });

  describe('aggregateRunnerSummaries', () => {
    test('aggregates 3 distributed runners with exact sums, weighted avg, conservative percentiles, and Little Law VUs', () => {
      const r1: K6RunnerSummaryPayload = {
        v: 1,
        vus: { min: 1, max: 100, value: 0 },
        vus_max: { max: 200 },
        scenarios: {
          browse: {
            iter: { avg: 1000, med: 900, p95: 1500, p99: 1900, max: 2200 },
            iterations: 1000,
            rate: 100,
            dropped: 0,
          },
          checkout: {
            iter: { avg: 2000, med: 1900, p95: 3000, p99: 3500, max: 4000 },
            iterations: 200,
            rate: 20,
            dropped: 1,
          },
        },
      };

      const r2: K6RunnerSummaryPayload = {
        v: 1,
        vus: { min: 1, max: 120, value: 0 },
        vus_max: { max: 200 },
        scenarios: {
          browse: {
            iter: { avg: 1500, med: 1300, p95: 2100, p99: 2600, max: 3100 },
            iterations: 2000,
            rate: 100,
            dropped: 3,
          },
          checkout: {
            iter: { avg: 2500, med: 2400, p95: 3800, p99: 4200, max: 5000 },
            iterations: 200,
            rate: 20,
            dropped: 2,
          },
        },
        thresholdsFailed: ['http_req_duration: p(95)<2000'],
      };

      const r3: K6RunnerSummaryPayload = {
        v: 1,
        vus: { min: 1, max: 110, value: 0 },
        vus_max: { max: 200 },
        scenarios: {
          browse: {
            iter: { avg: 1200, med: 1100, p95: 1700, p99: 2000, max: 2400 },
            iterations: 1000,
            rate: 100,
            dropped: 0,
          },
          checkout: {
            iter: { avg: 2100, med: 2000, p95: 3200, p99: 3600, max: 4100 },
            iterations: 200,
            rate: 20,
            dropped: 0,
          },
        },
        thresholdsFailed: ['http_req_duration: p(95)<2000', 'http_req_failed: rate<0.01'],
      };

      const agg = aggregateRunnerSummaries([
        { podName: 'run-1', payload: r1 },
        { podName: 'run-2', payload: r2 },
        { podName: 'run-3', payload: r3 },
      ]);

      expect(agg.runnerCount).toBe(3);
      expect(agg.pods).toEqual(['run-1', 'run-2', 'run-3']);
      expect(agg.peakVUs).toBe(330);
      expect(agg.totalVUsMax).toBe(600);
      expect(agg.totalIterations).toBe(4600);
      expect(agg.totalDropped).toBe(6);

      // Weighted avg for browse: (1000*1000 + 1500*2000 + 1200*1000) / 4000 = 5200000 / 4000 = 1300
      expect(agg.scenarios.browse.iterations).toBe(4000);
      expect(agg.scenarios.browse.rate).toBe(300);
      expect(agg.scenarios.browse.dropped).toBe(3);
      expect(agg.scenarios.browse.iter).toEqual({
        avgMs: 1300,
        medMs: 1300,
        p95Ms: 2100,
        p99Ms: 2600,
        maxMs: 3100,
      });
      // Little's Law: 300/s * 1.3s = 390 estimated VUs
      expect(agg.scenarios.browse.estimatedVUs).toBe(390);

      // Checkout weighted avg: (2000 + 2500 + 2100) / 3 = 2200
      expect(agg.scenarios.checkout.iter?.avgMs).toBe(2200);
      expect(agg.scenarios.checkout.iter?.p95Ms).toBe(3800);
      expect(agg.scenarios.checkout.dropped).toBe(3);
      expect(agg.scenarios.checkout.estimatedVUs).toBe(132);

      // Failed thresholds deduplicated and tracked per pod
      expect(agg.thresholdsFailed).toEqual([
        'http_req_duration: p(95)<2000',
        'http_req_failed: rate<0.01',
      ]);
      expect(agg.thresholdsFailedByPod['run-1']).toBeUndefined();
      expect(agg.thresholdsFailedByPod['run-2']).toEqual(['http_req_duration: p(95)<2000']);
      expect(agg.thresholdsFailedByPod['run-3']).toHaveLength(2);
      expect(agg.aggregationNotes.length).toBeGreaterThanOrEqual(2);
    });

    test('handles empty runner list cleanly', () => {
      const agg = aggregateRunnerSummaries([]);
      expect(agg.runnerCount).toBe(0);
      expect(agg.peakVUs).toBe(0);
      expect(agg.totalIterations).toBe(0);
      expect(agg.scenarios).toEqual({});
    });
  });

  describe('detectLogErrors', () => {
    test('detects Insufficient VUs, socket/fd exhaustion, OOM, and script exceptions with counts', () => {
      const logs = [
        'time="2026-12-09T10:00:01Z" level=warning msg="Insufficient VUs, reached 200 active VUs and cannot initialize more" executor=constant-arrival-rate',
        'time="2026-12-09T10:00:02Z" level=warning msg="Insufficient VUs, reached 200 active VUs and cannot initialize more" executor=constant-arrival-rate',
        'level=warning msg="Request Failed" error="dial tcp 10.0.0.5:443: socket: too many open files"',
        'level=warning msg="Request Failed" error="dial tcp 10.0.0.5:443: connect: cannot assign requested address"',
        'level=error msg="TypeError: Cannot read property \'id\' of undefined"',
      ].join('\n');

      const diagnostics = detectLogErrors(logs);
      const byCode = new Map(diagnostics.map((d) => [d.code, d]));

      expect(byCode.get('INSUFFICIENT_VUS')?.occurrences).toBe(2);
      expect(byCode.get('INSUFFICIENT_VUS')?.severity).toBe('warning');
      expect(byCode.get('TOO_MANY_OPEN_FILES')?.occurrences).toBe(1);
      expect(byCode.get('EPHEMERAL_PORTS_EXHAUSTED')?.occurrences).toBe(1);
      expect(byCode.get('SCRIPT_EXCEPTION')?.occurrences).toBe(1);
    });

    test('returns empty array for clean logs', () => {
      expect(detectLogErrors('level=info msg="running test"\nK6CTL_SUMMARY {"v":1,"scenarios":{}}\n')).toEqual([]);
    });
  });
});
