import { describe, expect, test } from '@jest/globals';
import type * as k8s from '@kubernetes/client-node';
import { K6ctlConfigSchema, type K6ctlConfig } from '../../../src/core/config/schema';
import { resolveEnvVars } from '../../../src/core/config/env';
import { ValidationError } from '../../../src/core/errors';
import {
  ANNOTATION_CLEANUP_POLICY,
  ANNOTATION_OPTIONS_HASH,
  ANNOTATION_SCRIPT_PATH,
  ANNOTATION_SMART_PLAN,
  ANNOTATION_VERSION,
  LABEL_MANAGED_BY,
  LABEL_PROFILE,
  LABEL_ROLE,
  LABEL_RUN,
  LABEL_SCRIPT,
  LABEL_SCRIPT_HASH,
  LABEL_USER,
  MANAGED_BY_VALUE,
  buildK6ctlLabels,
  classifyPodRole,
  escapeK6Argument,
} from '../../../src/core/k8s/types';
import {
  CONFIGMAP_MAX_ARCHIVE_BYTES,
  buildTestRunManifest,
  redactManifests,
  resolveStorageStrategy,
} from '../../../src/core/k8s/manifestBuilder';

function makeConfig(overrides: Record<string, unknown> = {}): K6ctlConfig {
  return K6ctlConfigSchema.parse(overrides);
}

describe('k8s types helpers (classifyPodRole, labels, escapeK6Argument)', () => {
  test('classifyPodRole handles labels and k6-operator naming conventions (fix B13)', () => {
    const makePod = (name: string, labels: Record<string, string> = {}): k8s.V1Pod => ({
      metadata: { name, labels },
    });

    expect(classifyPodRole(makePod('checkout-1-abcde', { runner: 'true' }))).toBe('runner');
    expect(classifyPodRole(makePod('checkout-2-xyz12'))).toBe('runner');
    expect(classifyPodRole(makePod('checkout-initializer-ab12c'))).toBe('initializer');
    expect(classifyPodRole(makePod('checkout-initializer'))).toBe('initializer');
    expect(classifyPodRole(makePod('checkout-starter-df34e'))).toBe('starter');
    expect(classifyPodRole(makePod('checkout-stopper-99aaa'))).toBe('stopper');
    expect(classifyPodRole(makePod('archive-uploader-1234abcd'))).toBe('uploader');
    expect(classifyPodRole(makePod('custom-pod', { [LABEL_ROLE]: 'uploader' }))).toBe('uploader');
    expect(classifyPodRole(makePod('unrelated-pod'))).toBe('other');
  });

  test('buildK6ctlLabels sanitizes values and enforces <= 63 chars', () => {
    const labels = buildK6ctlLabels({
      runName: 'Checkout_Test-01',
      scriptName: 'My Super Long Script Name With Accents ÁÉÍÓÚ And Spaces That Exceeds Sixty Three Characters.js',
      scriptHash: 'ABC123DEF456',
      user: 'Juan.Perez@Example.COM',
      profiles: ['preprod', 'smoke'],
    });

    expect(labels[LABEL_MANAGED_BY]).toBe(MANAGED_BY_VALUE);
    expect(labels[LABEL_RUN]).toBe('checkout_test-01');
    expect(labels[LABEL_USER]).toBe('juan.perez-example.com');
    expect(labels[LABEL_PROFILE]).toBe('preprod-smoke');
    for (const value of Object.values(labels)) {
      expect(value.length).toBeLessThanOrEqual(63);
      expect(value).toMatch(/^[a-z0-9](?:[-a-z0-9_.]*[a-z0-9])?$/);
    }
  });

  test('escapeK6Argument leaves safe args untouched and shell-quotes spaces/quotes/metachars', () => {
    expect(escapeK6Argument('--tag')).toBe('--tag');
    expect(escapeK6Argument('testid=checkout-a1b2')).toBe('testid=checkout-a1b2');
    expect(escapeK6Argument('hello world')).toBe("'hello world'");
    expect(escapeK6Argument("it's a test")).toBe("'it'\\''s a test'");
    expect(escapeK6Argument('p(95)')).toBe("'p(95)'");
    expect(escapeK6Argument('')).toBe("''");
  });
});

describe('k8s manifestBuilder', () => {
  test('uses spec.args vs spec.arguments according to operator.argsMode and CRD capabilities', () => {
    const configAuto = makeConfig({
      operator: { argsMode: 'auto' },
      k6: { args: ['--tag', 'env=preprod', '--tag', 'note=hello world'] },
    });

    // CRD v1.6 supports spec.args -> uses array
    const withArgs = buildTestRunManifest({
      runName: 'checkout-a1b2',
      namespace: 'perf',
      config: configAuto,
      parallelism: 2,
      capabilities: { supportsSpecArgs: true },
    });
    expect(withArgs.manifest.spec.args).toEqual([
      '--tag',
      'env=preprod',
      '--tag',
      'note=hello world',
      '--summary-mode=full',
    ]);
    expect(withArgs.manifest.spec.arguments).toBeUndefined();

    // CRD v1.1 lacks spec.args -> falls back to escaped spec.arguments
    const withArguments = buildTestRunManifest({
      runName: 'checkout-a1b2',
      namespace: 'perf',
      config: configAuto,
      parallelism: 2,
      capabilities: { supportsSpecArgs: false },
    });
    expect(withArguments.manifest.spec.args).toBeUndefined();
    expect(withArguments.manifest.spec.arguments).toBe(
      "--tag env=preprod --tag 'note=hello world' --summary-mode=full",
    );

    // Explicit argsMode: 'args' overrides capabilities
    const forcedArgs = buildTestRunManifest({
      runName: 'checkout-a1b2',
      namespace: 'perf',
      config: makeConfig({ operator: { argsMode: 'args' }, k6: { args: ['--http-debug'] } }),
      parallelism: 1,
      capabilities: { supportsSpecArgs: false },
    });
    expect(forcedArgs.manifest.spec.args).toEqual(['--http-debug', '--summary-mode=full']);

    // Explicit argsMode: 'arguments' overrides capabilities
    const forcedString = buildTestRunManifest({
      runName: 'checkout-a1b2',
      namespace: 'perf',
      config: makeConfig({
        operator: { argsMode: 'arguments' },
        k6: { args: ['--tag', "msg=can't fail"] },
      }),
      parallelism: 1,
      capabilities: { supportsSpecArgs: true },
    });
    expect(forcedString.manifest.spec.args).toBeUndefined();
    expect(forcedString.manifest.spec.arguments).toContain("'msg=can'\\''t fail'");
  });

  test('sets spec.initializer.disabled only when CRD supports it and --out cloud is absent', () => {
    const config = makeConfig({ operator: { disableInitializer: true } });

    const supported = buildTestRunManifest({
      runName: 'run-1',
      namespace: 'perf',
      config,
      parallelism: 2,
      capabilities: { supportsDisableInitializer: true },
    });
    expect(supported.manifest.spec.initializer?.disabled).toBe(true);
    expect(supported.warnings).toHaveLength(0);

    const unsupportedCrd = buildTestRunManifest({
      runName: 'run-2',
      namespace: 'perf',
      config,
      parallelism: 2,
      capabilities: { supportsDisableInitializer: false },
    });
    expect(unsupportedCrd.manifest.spec.initializer?.disabled).toBeUndefined();
    expect(unsupportedCrd.warnings.some((w) => w.includes('spec.initializer.disabled'))).toBe(true);

    const withCloudOut = buildTestRunManifest({
      runName: 'run-3',
      namespace: 'perf',
      config,
      parallelism: 2,
      extraArgs: ['--out', 'cloud'],
      capabilities: { supportsDisableInitializer: true },
    });
    expect(withCloudOut.manifest.spec.initializer?.disabled).toBeUndefined();
    expect(withCloudOut.warnings.some((w) => w.includes('--out cloud'))).toBe(true);
  });

  test('omits and strips --summary-mode=disabled when handleSummary wrapper is active (§9.8)', () => {
    const disabledCfg = makeConfig({
      operator: { argsMode: 'args' },
      k6: { summaryMode: 'disabled', args: ['--summary-mode=disabled'] },
    });

    const withWrapper = buildTestRunManifest({
      runName: 'run-wrap',
      namespace: 'perf',
      config: disabledCfg,
      parallelism: 1,
      wrapperActive: true,
      extraArgs: ['--summary-mode', 'disabled'],
    });
    expect(withWrapper.manifest.spec.args ?? []).not.toContain('--summary-mode=disabled');
    expect(withWrapper.manifest.spec.args ?? []).not.toContain('--summary-mode');
    expect(withWrapper.warnings.some((w) => w.includes('--summary-mode=disabled'))).toBe(true);

    // Without wrapper, summaryMode: disabled IS passed to k6
    const withoutWrapper = buildTestRunManifest({
      runName: 'run-nowrap',
      namespace: 'perf',
      config: makeConfig({ operator: { argsMode: 'args' }, k6: { summaryMode: 'disabled' } }),
      parallelism: 1,
      wrapperActive: false,
    });
    expect(withoutWrapper.manifest.spec.args).toContain('--summary-mode=disabled');

    // Compact mode is passed even with wrapper active
    const compactWithWrapper = buildTestRunManifest({
      runName: 'run-compact',
      namespace: 'perf',
      config: makeConfig({ operator: { argsMode: 'args' }, k6: { summaryMode: 'compact' } }),
      parallelism: 1,
      wrapperActive: true,
    });
    expect(compactWithWrapper.manifest.spec.args).toContain('--summary-mode=compact');
  });

  test('propagates k6ctl and custom labels to TestRun, runner, initializer, and starter (§7.1)', () => {
    const config = makeConfig({
      runner: { metadata: { labels: { team: 'perf' }, annotations: { 'custom/runner': 'yes' } } },
      initializer: { metadata: { labels: { stage: 'init' } } },
      starter: { metadata: { labels: { stage: 'start' } } },
    });

    const res = buildTestRunManifest({
      runName: 'checkout-1a2b',
      namespace: 'perf',
      config,
      parallelism: 3,
      scriptName: 'checkout.js',
      scriptPath: '/repo/tests/checkout.js',
      scriptHash: 'abc12345',
      optionsHash: 'opt98765',
      user: 'alice',
      profiles: ['preprod', 'smoke'],
      k6ctlVersion: '2.0.0',
      smartPlanSummary: { parallelism: 3, peakMaxVUs: 900 },
      extraLabels: { release: 'v42' },
    });

    const expectedCommon = {
      [LABEL_MANAGED_BY]: MANAGED_BY_VALUE,
      [LABEL_RUN]: 'checkout-1a2b',
      [LABEL_SCRIPT]: 'checkout.js',
      [LABEL_SCRIPT_HASH]: 'abc12345',
      [LABEL_USER]: 'alice',
      [LABEL_PROFILE]: 'preprod-smoke',
      release: 'v42',
    };

    expect(res.manifest.metadata.labels).toMatchObject(expectedCommon);
    expect(res.manifest.spec.runner?.metadata?.labels).toMatchObject({
      ...expectedCommon,
      team: 'perf',
    });
    expect(res.manifest.spec.runner?.metadata?.annotations).toEqual({ 'custom/runner': 'yes' });
    expect(res.manifest.spec.initializer?.metadata?.labels).toMatchObject({
      ...expectedCommon,
      stage: 'init',
    });
    expect(res.manifest.spec.starter?.metadata?.labels).toMatchObject({
      ...expectedCommon,
      stage: 'start',
    });

    expect(res.manifest.metadata.annotations).toEqual({
      [ANNOTATION_SCRIPT_PATH]: '/repo/tests/checkout.js',
      [ANNOTATION_OPTIONS_HASH]: 'opt98765',
      [ANNOTATION_VERSION]: '2.0.0',
      [ANNOTATION_SMART_PLAN]: JSON.stringify({ parallelism: 3, peakMaxVUs: 900 }),
      [ANNOTATION_CLEANUP_POLICY]: 'on-success',
    });
  });

  test('resolves storage strategies: auto 700 KB threshold, configmap, pvc (readOnly + RWO warning), existing-pvc, local', () => {
    expect(resolveStorageStrategy('auto', CONFIGMAP_MAX_ARCHIVE_BYTES)).toBe('configmap');
    expect(resolveStorageStrategy('auto', CONFIGMAP_MAX_ARCHIVE_BYTES + 1)).toBe('pvc');
    expect(resolveStorageStrategy('configmap', 2_000_000)).toBe('configmap');
    expect(resolveStorageStrategy('pvc', 1024)).toBe('pvc');
    expect(resolveStorageStrategy('existing-pvc', 1024)).toBe('existing-pvc');
    expect(resolveStorageStrategy('local', 1024)).toBe('local');

    // auto > 700KB -> pvc with readOnly=true and RWO + parallelism>1 warning (fix B5)
    const pvcRes = buildTestRunManifest({
      runName: 'big-test',
      namespace: 'perf',
      config: makeConfig({ script: { storage: 'auto', pvc: { accessMode: 'ReadWriteOnce', readOnly: true } } }),
      parallelism: 4,
      archiveSizeBytes: CONFIGMAP_MAX_ARCHIVE_BYTES + 50,
      archiveFilename: 'big.tar',
    });
    expect(pvcRes.storageStrategy).toBe('pvc');
    expect(pvcRes.pvcName).toBe('big-test-script');
    expect(pvcRes.manifest.spec.script).toEqual({
      volumeClaim: { name: 'big-test-script', file: 'big.tar', readOnly: true },
    });
    expect(pvcRes.warnings.some((w) => w.includes('ReadWriteOnce') && w.includes('parallelism=4'))).toBe(true);

    // pvc with ReadWriteMany -> no RWO warning
    const rwxRes = buildTestRunManifest({
      runName: 'rwx-test',
      namespace: 'perf',
      config: makeConfig({ script: { storage: 'pvc', pvc: { accessMode: 'ReadWriteMany', readOnly: false } } }),
      parallelism: 4,
      archiveFilename: 'big.tar',
    });
    expect(rwxRes.manifest.spec.script).toEqual({
      volumeClaim: { name: 'rwx-test-script', file: 'big.tar', readOnly: false },
    });
    expect(rwxRes.warnings).toHaveLength(0);

    // existing-pvc
    const existingPvcRes = buildTestRunManifest({
      runName: 'shared-run',
      namespace: 'perf',
      config: makeConfig({ script: { storage: 'existing-pvc', pvc: { existingClaim: 'shared-scripts-pvc' } } }),
      parallelism: 2,
      archiveFilename: 'suite.tar',
    });
    expect(existingPvcRes.pvcName).toBe('shared-scripts-pvc');
    expect(existingPvcRes.manifest.spec.script).toEqual({
      volumeClaim: { name: 'shared-scripts-pvc', file: 'suite.tar', readOnly: true },
    });

    // existing-pvc missing existingClaim throws ValidationError
    expect(() =>
      buildTestRunManifest({
        runName: 'bad-pvc',
        namespace: 'perf',
        config: makeConfig({ script: { storage: 'existing-pvc' } }),
        parallelism: 1,
      }),
    ).toThrow(ValidationError);

    // local strategy
    const localRes = buildTestRunManifest({
      runName: 'local-run',
      namespace: 'perf',
      config: makeConfig({ script: { storage: 'local' } }),
      parallelism: 1,
      localFilePath: '/scripts/checkout.js',
    });
    expect(localRes.manifest.spec.script).toEqual({ localFile: '/scripts/checkout.js' });
  });

  test('handles envAsSecret, Prometheus vars (omitted during calibration), no default sysctls (B15), and config.patch', () => {
    const resolvedEnv = resolveEnvVars({
      BASE_URL: 'https://staging.example.com',
      API_TOKEN: 'super-secret-token',
      DB_PASS: { secretRef: { name: 'db-creds', key: 'password' } },
      REGION: { configMapRef: { name: 'env-params', key: 'region' } },
    });

    const config = makeConfig({
      envAsSecret: true,
      operator: { argsMode: 'args' },
      output: {
        prometheus: {
          serverUrl: 'http://prom:9090/api/v1/write',
          trendStats: ['avg', 'p(95)', 'p(99)'],
        },
      },
      runner: {
        imagePullSecrets: ['regcred'],
        nodeSelector: { workload: 'k6' },
      },
      patch: {
        metadata: { annotations: { 'extra/patched': 'true' } },
        spec: { runner: { activeDeadlineSeconds: 600 } },
      },
    });

    const res = buildTestRunManifest({
      runName: 'sec-run',
      namespace: 'perf',
      config,
      parallelism: 2,
      resolvedEnv,
      tags: { service: 'checkout' },
    });

    // Ephemeral Secret generated with literals, attached via envFrom
    expect(res.secretManifest).toBeDefined();
    expect(res.secretManifest?.metadata?.name).toBe('sec-run-env');
    expect(res.secretManifest?.stringData).toEqual({
      BASE_URL: 'https://staging.example.com',
      API_TOKEN: 'super-secret-token',
    });
    expect(res.manifest.spec.runner?.envFrom).toEqual([{ secretRef: { name: 'sec-run-env' } }]);

    // runner.env only has secretRef, configMapRef, and Prometheus vars (not literals)
    const envNames = (res.manifest.spec.runner?.env ?? []).map((e) => e.name);
    expect(envNames).toEqual([
      'DB_PASS',
      'REGION',
      'K6_PROMETHEUS_RW_SERVER_URL',
      'K6_PROMETHEUS_RW_TREND_STATS',
    ]);
    expect(res.manifest.spec.args).toContain('--out');
    expect(res.manifest.spec.args).toContain('experimental-prometheus-rw');
    expect(res.manifest.spec.args).toContain('testid=sec-run');
    expect(res.manifest.spec.args).toContain('service=checkout');

    // No default sysctls injected (fix B15)
    expect(res.manifest.spec.runner?.securityContext).toBeUndefined();
    expect(res.manifest.spec.runner?.imagePullSecrets).toEqual([{ name: 'regcred' }]);

    // config.patch applied
    expect(res.manifest.metadata.annotations?.['extra/patched']).toBe('true');
    expect((res.manifest.spec.runner as Record<string, unknown>).activeDeadlineSeconds).toBe(600);

    // Calibration omits Prometheus output and env vars
    const calibRes = buildTestRunManifest({
      runName: 'calib-run',
      namespace: 'perf',
      config: makeConfig({
        operator: { argsMode: 'args' },
        output: { prometheus: { serverUrl: 'http://prom:9090/api/v1/write' } },
      }),
      parallelism: 1,
      isCalibration: true,
    });
    expect(calibRes.manifest.spec.args ?? []).not.toContain('experimental-prometheus-rw');
    expect(calibRes.manifest.spec.runner?.env).toBeUndefined();
  });

  test('redactManifests clones manifests and redacts sensitive values and Secret payloads (§10)', () => {
    const resolvedEnv = resolveEnvVars({
      API_TOKEN: 'tok_live_987654',
      CUSTOM_HEADER: 'custom-secret-value',
      PUBLIC_URL: 'https://example.com',
    });

    const built = buildTestRunManifest({
      runName: 'redact-run',
      namespace: 'perf',
      config: makeConfig({ envAsSecret: false, operator: { argsMode: 'args' } }),
      parallelism: 1,
      resolvedEnv,
      extraArgs: ['--tag', 'leak=custom-secret-value'],
    });

    const builtWithSecret = buildTestRunManifest({
      runName: 'redact-sec',
      namespace: 'perf',
      config: makeConfig({ envAsSecret: true }),
      parallelism: 1,
      resolvedEnv,
    });

    const originalList = [
      built.manifest as Record<string, unknown>,
      builtWithSecret.secretManifest as unknown as Record<string, unknown>,
    ];
    const redacted = redactManifests(originalList, ['tok_live_987654', 'custom-secret-value']);

    // Original objects remain unmutated
    const origEnv = (built.manifest.spec.runner?.env ?? []) as Array<{ name: string; value?: string }>;
    expect(origEnv.find((e) => e.name === 'API_TOKEN')?.value).toBe('tok_live_987654');
    expect(builtWithSecret.secretManifest?.stringData?.PUBLIC_URL).toBe('https://example.com');

    // Redacted TestRun hides sensitive env vars and matching values in args
    const redTestRun = redacted[0] as typeof built.manifest;
    const redEnv = (redTestRun.spec.runner?.env ?? []) as Array<{ name: string; value?: string }>;
    expect(redEnv.find((e) => e.name === 'API_TOKEN')?.value).toBe('[REDACTED]');
    expect(redEnv.find((e) => e.name === 'CUSTOM_HEADER')?.value).toBe('[REDACTED]');
    expect(redEnv.find((e) => e.name === 'PUBLIC_URL')?.value).toBe('https://example.com');
    expect(redTestRun.spec.args).toContain('leak=[REDACTED]');

    // Redacted Secret hides all stringData entries
    const redSecret = redacted[1] as unknown as k8s.V1Secret;
    expect(redSecret.stringData).toEqual({
      API_TOKEN: '[REDACTED]',
      CUSTOM_HEADER: '[REDACTED]',
      PUBLIC_URL: '[REDACTED]',
    });
  });
});
