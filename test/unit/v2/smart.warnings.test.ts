import { describe, expect, test } from '@jest/globals';
import { analyzeScriptWarnings } from '../../../src/core/smart/warnings';
import type { K6InspectResult, K6ScenarioConfig } from '../../../src/core/script/types';

describe('smart warnings (§9.9)', () => {
  test('emits all §9.9 warning codes when triggered', () => {
    const scenarios: Record<string, K6ScenarioConfig> = {
      api: {
        executor: 'constant-arrival-rate',
        rate: 100,
        timeUnit: '1s',
        duration: '5m',
        preAllocatedVUs: 10,
        maxVUs: 10, // low maxVUs relative to preAllocatedVUs / TPS when smart disabled
      },
    };

    const inspect: K6InspectResult = {
      discardResponseBodies: false,
      noConnectionReuse: true,
      systemTags: ['status', 'method', 'url'],
      thresholds: {
        http_reqs: ['count>10000', 'rate>50'],
        http_req_failed: ['rate<0.01'], // ratio threshold -> should NOT trigger absolute warning
        http_req_duration: [{ threshold: 'p(95)<500', abortOnFail: true }],
      },
      scenarios,
    };

    const warnings = analyzeScriptWarnings({
      inspect,
      scenarios,
      parallelism: 4,
      smartEnabled: false,
      hasSetup: true,
      hasTeardown: true,
      usesOpenWithoutSharedArray: true,
      hasExternalOutput: true,
      runnerResources: {
        requests: { cpu: '1' },
        limits: { cpu: '500m' },
      },
    });

    const codes = warnings.map((w) => w.code);
    expect(codes).toContain('DISCARD_RESPONSE_BODIES_DISABLED');
    expect(codes).toContain('HIGH_CARDINALITY_URL_TAG');
    expect(codes).toContain('ABSOLUTE_THRESHOLD_DISTRIBUTED');
    expect(codes).toContain('SETUP_TEARDOWN_DISTRIBUTED');
    expect(codes).toContain('ABORT_ON_FAIL_DISTRIBUTED');
    expect(codes).toContain('OPEN_WITHOUT_SHARED_ARRAY');
    expect(codes).toContain('NO_CONNECTION_REUSE_HIGH_TPS');
    expect(codes).toContain('ARRIVAL_RATE_LOW_MAX_VUS');
    expect(codes).toContain('CPU_LIMIT_BELOW_REQUEST');

    // http_req_failed: rate<0.01 must NOT produce an ABSOLUTE_THRESHOLD_DISTRIBUTED warning
    const absWarnings = warnings.filter((w) => w.code === 'ABSOLUTE_THRESHOLD_DISTRIBUTED');
    expect(absWarnings).toHaveLength(2);
    expect(absWarnings.every((w) => !w.message.includes('http_req_failed'))).toBe(true);
  });

  test('does NOT emit HIGH_CARDINALITY_URL_TAG without external output and respects ignoreWarnings', () => {
    const scenarios: Record<string, K6ScenarioConfig> = {
      api: { executor: 'constant-vus', vus: 5, duration: '1m' },
    };
    const inspect: K6InspectResult = {
      discardResponseBodies: false,
      systemTags: ['url', 'status'],
      scenarios,
    };

    const withoutExt = analyzeScriptWarnings({
      inspect,
      scenarios,
      parallelism: 1,
      smartEnabled: true,
      hasExternalOutput: false,
    });
    expect(withoutExt.map((w) => w.code)).toEqual(['DISCARD_RESPONSE_BODIES_DISABLED']);

    const silenced = analyzeScriptWarnings({
      inspect,
      scenarios,
      parallelism: 1,
      smartEnabled: true,
      hasExternalOutput: true,
      ignoreWarnings: ['discard_response_bodies_disabled', 'HIGH_CARDINALITY_URL_TAG'],
    });
    expect(silenced).toEqual([]);
  });
});
