import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as k8s from '@kubernetes/client-node';

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn(),
  Watch: jest.fn(),
}));

import type { LoadedConfig } from '../../../src/core/config/loader';
import { K6ctlConfigSchema } from '../../../src/core/config/schema';
import {
  CapacityError,
  ClusterError,
  ConfigError,
  ExitCode,
  ValidationError,
} from '../../../src/core/errors';
import type { K8sClient } from '../../../src/core/k8s/client';
import {
  LABEL_MANAGED_BY,
  LABEL_USER,
  MANAGED_BY_VALUE,
  type ClusterCapabilities,
  type TestRunResource,
} from '../../../src/core/k8s/types';
import { renderDashboardUrl } from '../../../src/core/runs/dashboard';
import {
  executeCalibrate,
  executeRun,
  prepareRunPlan,
  resolveScriptPath,
  type DeployDependencies,
} from '../../../src/core/runs/deploy';
import { listRuns } from '../../../src/core/runs/list';
import { fetchOrStreamLogs } from '../../../src/core/runs/logs';
import {
  formatCapacityFailure,
  formatEfficiencyReport,
  formatPlanTable,
  formatRunSummary,
} from '../../../src/core/runs/planFormatter';
import { collectRunStatus } from '../../../src/core/runs/status';
import type { WaitResult } from '../../../src/core/runs/types';
import type { ArchiveInfo, K6InspectResult } from '../../../src/core/script/types';
import type { CapacityEvaluationResult } from '../../../src/core/smart/capacity';
import { HistoryStore } from '../../../src/core/smart/history';
import { setColorEnabled } from '../../../src/ui/colors';
import { configureLogger } from '../../../src/ui/logger';
import type { PromptChoice } from '../../../src/ui/prompts';
import { PhaseTimer } from '../../../src/ui/timing';

function makeLoadedConfig(
  overrides: Record<string, unknown> = {},
  configDir = '/tmp',
): LoadedConfig {
  const config = K6ctlConfigSchema.parse({
    namespace: 'perf',
    runner: {
      image: 'grafana/k6:latest',
      resources: {
        requests: { cpu: '1', memory: '1Gi' },
        limits: { cpu: '2', memory: '2Gi' },
      },
    },
    ...overrides,
  });

  return {
    config,
    configDir,
    activeProfiles: ['preprod'],
    user: 'alice',
    runtime: {
      output: 'table',
      noColor: true,
      yes: true,
    },
    sources: {},
  };
}

function makeInspectResult(): K6InspectResult {
  return {
    scenarios: {
      checkout: {
        executor: 'constant-arrival-rate',
        rate: 100,
        timeUnit: '1s',
        duration: '2m',
        preAllocatedVUs: 1,
        maxVUs: 10,
      },
    },
    discardResponseBodies: false,
  };
}

function makeMockCapabilities(
  overrides: Partial<ClusterCapabilities> = {},
): ClusterCapabilities {
  return {
    canManageTestRuns: true,
    canManageConfigMaps: true,
    canManageSecrets: true,
    canManagePVCs: true,
    canManagePods: true,
    canDeleteJobs: true,
    canReadPodsLogs: true,
    canListNodes: true,
    canListAllPods: true,
    canReadResourceQuotas: true,
    canReadLimitRanges: true,
    canReadEvents: true,
    canProxyPods: true,
    canReadPodMetrics: true,
    canReadCRD: true,
    crdInstalled: true,
    supportsSpecArgs: true,
    supportsDisableInitializer: true,
    metricsServerAvailable: true,
    ...overrides,
  };
}

function makeMockClient(overrides: Partial<Record<keyof K8sClient, unknown>> = {}): K8sClient {
  return {
    getCurrentContext: jest.fn(() => 'gke-perf'),
    getKubeConfig: jest.fn(() => ({} as k8s.KubeConfig)),
    listTestRuns: jest.fn(async () => []),
    listNodes: jest.fn(async () => [
      {
        metadata: { name: 'node-1', labels: {} },
        spec: { unschedulable: false },
        status: {
          conditions: [{ type: 'Ready', status: 'True' }],
          allocatable: { cpu: '8', memory: '16Gi', pods: '110' },
        },
      },
    ]),
    listAllPods: jest.fn(async () => []),
    listResourceQuotas: jest.fn(async () => []),
    listLimitRanges: jest.fn(async () => []),
    createConfigMap: jest.fn(async () => ({ metadata: { name: 'cm' } })),
    deleteConfigMap: jest.fn(async () => true),
    createPVCWithArchive: jest.fn(async () => ({ metadata: { name: 'pvc' } })),
    deletePVC: jest.fn(async () => true),
    createEphemeralSecret: jest.fn(async () => ({ metadata: { name: 'sec' } })),
    deleteSecret: jest.fn(async () => true),
    createTestRun: jest.fn(async (manifest: TestRunResource) => ({
      ...manifest,
      metadata: { ...manifest.metadata, uid: 'uid-run-123' },
    })),
    patchOwnerReference: jest.fn(async () => undefined),
    ...overrides,
  } as unknown as K8sClient;
}

describe('renderDashboardUrl (§6.3, §8.3)', () => {
  test('replaces all template variables and returns undefined for empty template', () => {
    expect(
      renderDashboardUrl('', {
        name: 'r1',
        namespace: 'perf',
        script: 'checkout.js',
        startMs: 1000,
        endMs: 2000,
      }),
    ).toBeUndefined();

    const url = renderDashboardUrl(
      'https://grafana.example.com/d/k6?var-run={{name}}&var-ns={{namespace}}&var-script={{script}}&from={{startMs}}&to={{endMs}}&again={{name}}',
      {
        name: 'checkout-a1b2',
        namespace: 'perf-preprod',
        script: 'checkout.js',
        startMs: 1700000000000,
        endMs: 1700000600000,
      },
    );

    expect(url).toBe(
      'https://grafana.example.com/d/k6?var-run=checkout-a1b2&var-ns=perf-preprod&var-script=checkout.js&from=1700000000000&to=1700000600000&again=checkout-a1b2',
    );
  });
});

describe('deploy: prepareRunPlan, executeRun, executeCalibrate', () => {
  let tmpDir: string;
  let scriptPath: string;
  let createdTempArchives: string[];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-deploy-test-'));
    scriptPath = path.join(tmpDir, 'checkout.js');
    await fs.writeFile(
      scriptPath,
      'export const options = {}; export default function () {}\n',
      'utf8',
    );
    createdTempArchives = [];
    setColorEnabled(false);
    configureLogger({ stream: new PassThrough(), level: 'info', noColor: true });
  });

  afterEach(async () => {
    for (const p of createdTempArchives) {
      await fs.rm(p, { force: true }).catch(() => undefined);
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
    configureLogger({ stream: process.stderr, level: 'info', noColor: false });
  });

  function makeFakeArchiveBuilder(codeHash = 'code12345678', sizeBytes = 2048): DeployDependencies['buildScriptArchive'] {
    return jest.fn(async (): Promise<ArchiveInfo> => {
      const archivePath = path.join(
        tmpDir,
        `archive-${Math.random().toString(16).slice(2)}.tar`,
      );
      await fs.writeFile(archivePath, Buffer.alloc(sizeBytes, 1));
      createdTempArchives.push(archivePath);
      return {
        archivePath,
        archiveFilename: path.basename(archivePath),
        archiveSize: sizeBytes,
        scriptPath,
        scriptFilename: 'checkout.js',
        codeHash,
        optionsHash: 'opt987654321',
        hasSetup: false,
        hasTeardown: false,
        usesOpenWithoutSharedArray: false,
      };
    });
  }

  test('prepareRunPlan queries HistoryStore, applies --scale and --max-duration, evaluates capacity, and builds manifest', async () => {
    const historyDir = path.join(tmpDir, 'history');
    const historyStore = new HistoryStore(historyDir);
    await historyStore.saveCalibration(
      {
        codeHash: 'code12345678',
        context: 'gke-perf',
        namespace: 'perf',
        profileKey: 'preprod',
      },
      {
        durationSec: 60,
        scenarios: {
          checkout: { avgSec: 1.5, p50Sec: 1.4, p95Sec: 2.0, samples: 120 },
        },
        podMetrics: { memoryBytesPerVU: 4 * 1024 * 1024 },
      },
    );

    const client = makeMockClient();
    const archiveBuilder = makeFakeArchiveBuilder('code12345678');

    const planData = await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig({ auto: { sizeResources: true } }, tmpDir),
        client,
        capabilities: makeMockCapabilities(),
        historyStore,
        smart: true,
        scale: 0.5,
        maxDuration: '30s',
        runName: 'checkout-test',
        envFlags: ['BASE_URL=https://staging.local'],
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: archiveBuilder,
      },
    );

    expect(planData.runName).toBe('checkout-test');
    expect(planData.plan.source).toBe('calibrated');
    expect(planData.effectiveScenarios.checkout.rate).toBe(50);
    expect(planData.effectiveScenarios.checkout.duration).toBe('30s');
    expect(planData.capacity?.fits).toBe(true);
    expect(planData.manifestResult.manifest.metadata.name).toBe('checkout-test');
    expect(planData.manifestResult.storageStrategy).toBe('configmap');

    // Probe archive created during prepareRunPlan must be cleaned up immediately (fix B6)
    expect(createdTempArchives).toHaveLength(1);
    expect(existsSync(createdTempArchives[0])).toBe(false);

    // Formatters produce expected sections
    const planText = formatPlanTable(planData);
    expect(planText).toContain('checkout');
    expect(planText).toContain('calibración');
    expect(planText).toContain('Pico concurrente:');
  });

  test('prepareRunPlan fails fatally on invalid .env file (fix B2) and fails without TTY when script omitted (fix B10)', async () => {
    await fs.writeFile(path.join(tmpDir, '.env'), 'BROKEN_LINE_WITHOUT_EQUALS\n', 'utf8');

    await expect(
      prepareRunPlan(
        {
          scriptArg: scriptPath,
          cwd: tmpDir,
          loadedConfig: makeLoadedConfig({}, tmpDir),
        },
        {
          inspectScript: jest.fn(async () => makeInspectResult()),
          buildScriptArchive: makeFakeArchiveBuilder(),
        },
      ),
    ).rejects.toThrow(ConfigError);

    await fs.rm(path.join(tmpDir, '.env'), { force: true });

    await expect(
      prepareRunPlan(
        {
          cwd: tmpDir,
          loadedConfig: makeLoadedConfig({}, tmpDir),
        },
        {
          isTTY: () => false,
        },
      ),
    ).rejects.toThrow(ValidationError);
  });

  test('executeRun rolls back orphan ConfigMap and Secret and deletes local .tar if createTestRun fails (fix B6)', async () => {
    const client = makeMockClient({
      createTestRun: jest.fn(async () => {
        throw new ClusterError('API server rejected TestRun');
      }),
    });

    const archiveBuilder = makeFakeArchiveBuilder();

    await expect(
      executeRun(
        {
          scriptArg: scriptPath,
          cwd: tmpDir,
          loadedConfig: makeLoadedConfig({ envAsSecret: true }, tmpDir),
          client,
          capabilities: makeMockCapabilities(),
          historyStore: new HistoryStore(path.join(tmpDir, 'h')),
          runName: 'checkout-fail',
          envFlags: ['API_TOKEN=super-secret'],
          yes: true,
        },
        {
          inspectScript: jest.fn(async () => makeInspectResult()),
          buildScriptArchive: archiveBuilder,
        },
      ),
    ).rejects.toThrow(ClusterError);

    // Both ConfigMap and Secret were created, then rolled back on createTestRun failure
    expect(client.createConfigMap).toHaveBeenCalledTimes(1);
    expect(client.createEphemeralSecret).toHaveBeenCalledTimes(1);
    expect(client.deleteConfigMap).toHaveBeenCalledWith('checkout-fail-script', 'perf');
    expect(client.deleteSecret).toHaveBeenCalledWith('checkout-fail-env', 'perf');

    // All temporary .tar files were deleted in finally
    for (const tarPath of createdTempArchives) {
      expect(existsSync(tarPath)).toBe(false);
    }
  });

  test('executeRun blocks with CapacityError (exit code 3) without TTY when capacity is exceeded', async () => {
    const client = makeMockClient();
    const blockedCap: CapacityEvaluationResult = {
      method: 'nodes+quotas',
      fits: false,
      shouldBlock: true,
      requestedPods: 12,
      maxPodsFittable: 6,
      singlePodFitsEligibleNode: true,
      podRequestCpuMillis: 2000,
      podRequestMemoryBytes: 1024 ** 3,
      podLimitCpuMillis: 2000,
      podLimitMemoryBytes: 2 * 1024 ** 3,
      eligibleNodeCount: 3,
      totalNodeCount: 3,
      nodeSummaries: [],
      quotaViolations: [],
      limitRangeViolations: [],
      activeTestRuns: [],
      warnings: [],
      reasons: ['El plan requiere 12 pods × 2 CPU; hay capacidad para 6.'],
      alternatives: [
        {
          kind: 'reduce-tolerance',
          description: '--tolerance 2 → ~6 pods',
          suggestedTolerance: 2,
          resultingPods: 6,
        },
      ],
    };

    const capOut = formatCapacityFailure(blockedCap);
    expect(capOut).toContain('El plan requiere 12 pods');
    expect(capOut).toContain('a) --tolerance 2');

    let caught: unknown;
    try {
      await executeRun(
        {
          scriptArg: scriptPath,
          cwd: tmpDir,
          loadedConfig: makeLoadedConfig({}, tmpDir),
          client,
          capabilities: makeMockCapabilities(),
          historyStore: new HistoryStore(path.join(tmpDir, 'h')),
          smart: true,
          yes: true,
          outputStream: new PassThrough(),
        },
        {
          inspectScript: jest.fn(async () => makeInspectResult()),
          buildScriptArchive: makeFakeArchiveBuilder(),
          evaluateClusterCapacity: jest.fn(async () => blockedCap),
          isTTY: () => false,
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CapacityError);
    expect((caught as CapacityError).exitCode).toBe(ExitCode.CAPACITY_EXCEEDED);
    expect(client.createTestRun).not.toHaveBeenCalled();
  });

  test('executeRun happy path creates ConfigMap, TestRun, patches ownerReferences, runs preRun hooks, and waits', async () => {
    const client = makeMockClient();
    const mockHooks = jest.fn(async () => []);
    const mockWait = jest.fn(async (): Promise<WaitResult> => ({
      runName: 'checkout-ok',
      namespace: 'perf',
      stage: 'finished',
      exitCode: 0,
      result: 'passed',
      durationSec: 42,
      runners: [{ podName: 'checkout-ok-1-a', exitCode: 0, oomKilled: false, source: 'pod' }],
      expectedParallelism: 1,
      aggregated: null,
      efficiency: null,
      logDiagnostics: [],
      cleanedUp: true,
      cleanupPolicy: 'on-success',
    }));

    const res = await executeRun(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig(
          {
            hooks: {
              preRun: [{ name: 'prep', command: 'echo ok' }],
              postRun: [],
            },
          },
          tmpDir,
        ),
        client,
        capabilities: makeMockCapabilities(),
        historyStore: new HistoryStore(path.join(tmpDir, 'h')),
        runName: 'checkout-ok',
        wait: true,
        yes: true,
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
        executeHooks: mockHooks as unknown as DeployDependencies['executeHooks'],
        waitForRun: mockWait as unknown as DeployDependencies['waitForRun'],
      },
    );

    expect(res.dryRun).toBe(false);
    expect(res.createdRun?.metadata.name).toBe('checkout-ok');
    expect(res.waitResult?.exitCode).toBe(0);
    expect(mockHooks).toHaveBeenCalledTimes(1);
    expect(client.patchOwnerReference).toHaveBeenCalledWith(
      'ConfigMap',
      'checkout-ok-script',
      'perf',
      expect.objectContaining({ name: 'checkout-ok', uid: 'uid-run-123' }),
    );
    expect(mockWait).toHaveBeenCalledTimes(1);

    const summaryText = formatRunSummary(res.waitResult!);
    expect(summaryText).toContain('checkout-ok');
    expect(summaryText).toContain('1/1 OK');
  });

  test('executeCalibrate runs 1-pod calibration, warns on <45s duration and <30 samples, and saves to HistoryStore', async () => {
    const client = makeMockClient();
    const historyStore = new HistoryStore(path.join(tmpDir, 'cal-history'));

    const mockWait = jest.fn(async (): Promise<WaitResult> => ({
      runName: 'cal-checkout-1234',
      namespace: 'perf',
      stage: 'finished',
      exitCode: 0,
      result: 'passed',
      durationSec: 30,
      runners: [{ podName: 'cal-checkout-1234-1-a', exitCode: 0, oomKilled: false, source: 'pod' }],
      expectedParallelism: 1,
      aggregated: {
        runnerCount: 1,
        pods: ['cal-checkout-1234-1-a'],
        peakVUs: 10,
        totalVUsMax: 50,
        totalIterations: 20,
        totalDropped: 0,
        scenarios: {
          checkout: {
            scenario: 'checkout',
            iterations: 20, // < 30 -> low sample warning
            rate: 5,
            dropped: 0,
            iter: { avgMs: 800, medMs: 750, p95Ms: 1200, p99Ms: 1400, maxMs: 1600 },
            estimatedVUs: 4,
            runnerCount: 1,
          },
        },
        thresholdsFailedByPod: {},
        thresholdsFailed: [],
        aggregationNotes: [],
      },
      podMetrics: [
        {
          podName: 'cal-checkout-1234-1-a',
          peakCpuCores: 0.25,
          peakMemoryBytes: 50 * 1024 * 1024,
        },
      ],
      efficiency: null,
      logDiagnostics: [],
      cleanedUp: true,
      cleanupPolicy: 'always',
    }));

    const calRes = await executeCalibrate(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig(
          { output: { prometheus: { serverUrl: 'http://prom:9090/write' } } },
          tmpDir,
        ),
        client,
        capabilities: makeMockCapabilities(),
        historyStore,
        duration: '30s', // < 45s -> warning
        yes: true,
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder('calhash12345'),
        waitForRun: mockWait as unknown as DeployDependencies['waitForRun'],
      },
    );

    expect(calRes.durationSec).toBe(30);
    expect(calRes.lowSampleScenarios).toEqual([{ name: 'checkout', samples: 20 }]);
    expect(calRes.warnings.some((w) => w.includes('45s'))).toBe(true);
    expect(calRes.warnings.some((w) => w.includes('< 30'))).toBe(true);
    expect(calRes.podMetrics?.memoryBytesPerVU).toBe(5 * 1024 * 1024);

    // Ensure calibration TestRun was created with parallelism=1 and without Prometheus output
    const createdManifest = (client.createTestRun as jest.Mock).mock.calls[0][0] as TestRunResource;
    expect(createdManifest.spec.parallelism).toBe(1);
    expect(createdManifest.spec.args ?? []).not.toContain('experimental-prometheus-rw');

    // Saved under composite key (codeHash, context, namespace, profileKey)
    const saved = await historyStore.getBestMeasurement({
      codeHash: 'calhash12345',
      context: 'gke-perf',
      namespace: 'perf',
      profileKey: 'preprod',
    });
    expect(saved?.source).toBe('calibrated');
    expect(saved?.measurements.checkout.p95Sec).toBe(1.2);
  });

  test('prepareRunPlan logs timing summary in debug mode even when a phase fails', async () => {
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    configureLogger({ stream, level: 'debug', noColor: true });

    const timer = new PhaseTimer();
    const client = makeMockClient();

    await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig({}, tmpDir),
        client,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-timing')),
        timer,
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
        detectClusterCapabilities: jest.fn(async () => makeMockCapabilities()),
      },
    );

    const labels = timer.getEntries().map((e) => e.label);
    expect(labels).toEqual(
      expect.arrayContaining([
        'script.resolve',
        'script.k6Inspect',
        'script.signals',
        'script.probeArchive',
        'history.lookup',
        'auto.calculate',
        'k8s.capabilities',
        'k8s.capacity',
        'manifest.build',
      ]),
    );
    expect(Buffer.concat(chunks).toString('utf8')).toContain('timing summary (prepareRunPlan):');

    // Also verify summary logs when a step throws
    const errChunks: Buffer[] = [];
    const errStream = new PassThrough();
    errStream.on('data', (c: Buffer) => errChunks.push(c));
    configureLogger({ stream: errStream, level: 'debug', noColor: true });

    await expect(
      prepareRunPlan(
        {
          scriptArg: scriptPath,
          cwd: tmpDir,
          loadedConfig: makeLoadedConfig({}, tmpDir),
        },
        {
          inspectScript: jest.fn(async () => {
            throw new Error('inspect failed');
          }),
        },
      ),
    ).rejects.toThrow('inspect failed');

    const errLogs = Buffer.concat(errChunks).toString('utf8');
    expect(errLogs).toContain('timing: script.k6Inspect (');
    expect(errLogs).toContain('timing summary (prepareRunPlan):');
  });

  test('resolveScriptPath applies dir > script.dir > cwd priority, allows dist/ when explicit, supports depth 5 and include/exclude globs', async () => {
    const subCwd = path.join(tmpDir, 'subdir');
    await fs.mkdir(path.join(tmpDir, 'dist', 'nested', 'build'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'dist', 'helpers'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'dist', 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'dist', 'a', 'b', 'c', 'd', 'e', 'f'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'custom'), { recursive: true });
    await fs.mkdir(subCwd, { recursive: true });

    const distSmoke = path.join(tmpDir, 'dist', 'smoke.test.js');
    const distBuildFile = path.join(tmpDir, 'dist', 'nested', 'build', 'flow.test.js');
    const distHelper = path.join(tmpDir, 'dist', 'helpers', 'auth.test.js');
    const distNodeMod = path.join(tmpDir, 'dist', 'node_modules', 'pkg', 'ignored.test.js');
    const depth5File = path.join(tmpDir, 'dist', 'a', 'b', 'c', 'd', 'e', 'deep.test.js');
    const depth6File = path.join(tmpDir, 'dist', 'a', 'b', 'c', 'd', 'e', 'f', 'too-deep.test.js');
    const customScript = path.join(tmpDir, 'custom', 'only-cli.js');

    for (const f of [
      distSmoke,
      distBuildFile,
      distHelper,
      distNodeMod,
      depth5File,
      depth6File,
      customScript,
    ]) {
      await fs.writeFile(f, 'export default function () {}\n', 'utf8');
    }

    // 1. Explicit configScriptDir resolved relative to configDir (even when cwd is subdir):
    // scans dist/ and nested build/, ignores node_modules, reaches depth 5 (not 6), and applies include/exclude
    const capturedChoices: Array<PromptChoice<string>> = [];
    const selectedFromConfig = await resolveScriptPath(
      {
        cwd: subCwd,
        configDir: tmpDir,
        configScriptDir: './dist',
        include: ['**/*.test.js'],
        exclude: ['**/helpers/**'],
      },
      {
        isTTY: () => true,
        searchSelectPrompt: (async <T,>(_msg: string, choices: ReadonlyArray<PromptChoice<T>>) => {
          capturedChoices.push(...(choices as unknown as Array<PromptChoice<string>>));
          return choices[0].value;
        }) as DeployDependencies['searchSelectPrompt'],
      },
    );

    const foundValues = capturedChoices.map((c) => c.value);
    expect(foundValues).toEqual([depth5File, distBuildFile, distSmoke].sort((a, b) => a.localeCompare(b)));
    expect(foundValues).not.toContain(distHelper);
    expect(foundValues).not.toContain(distNodeMod);
    expect(foundValues).not.toContain(depth6File);
    expect(selectedFromConfig).toBe(foundValues[0]);

    // 2. CLI --dir overrides configScriptDir and resolves relative to cwd
    const selectedFromCliDir = await resolveScriptPath(
      {
        cwd: subCwd,
        dir: '../custom',
        configDir: tmpDir,
        configScriptDir: './dist',
      },
      {
        isTTY: () => true,
        searchSelectPrompt: (async <T,>(_msg: string, choices: ReadonlyArray<PromptChoice<T>>) =>
          choices[0].value) as DeployDependencies['searchSelectPrompt'],
      },
    );
    expect(selectedFromCliDir).toBe(customScript);

    // 3. Fallback to cwd (no dir / configScriptDir) still ignores dist/
    const cwdOnlyChoices: string[] = [];
    await resolveScriptPath(
      { cwd: tmpDir },
      {
        isTTY: () => true,
        searchSelectPrompt: (async <T,>(_msg: string, choices: ReadonlyArray<PromptChoice<T>>) => {
          cwdOnlyChoices.push(...choices.map((c) => String(c.value)));
          return choices[0].value;
        }) as DeployDependencies['searchSelectPrompt'],
      },
    );
    expect(cwdOnlyChoices).toContain(scriptPath);
    expect(cwdOnlyChoices).toContain(customScript);
    expect(cwdOnlyChoices).not.toContain(distSmoke);

    // 4. Empty match error mentions scanRoot and active include/exclude filters
    await expect(
      resolveScriptPath(
        {
          cwd: tmpDir,
          configDir: tmpDir,
          configScriptDir: './dist',
          include: ['**/*.nonexistent.js'],
          exclude: ['**/helpers/**'],
        },
        { isTTY: () => true },
      ),
    ).rejects.toThrow(/dist.*include=\[\*\*\/\*\.nonexistent\.js\].*exclude=\[\*\*\/helpers\/\*\*\]/);
  });

  test('prepareRunPlan runs script.buildCommand before script discovery, measures script.build, and honors skipBuild', async () => {
    const builtDir = path.join(tmpDir, 'dist');
    const builtScript = path.join(builtDir, 'generated.js');
    const timer = new PhaseTimer();

    const mockHooks = jest.fn<NonNullable<DeployDependencies['executeHooks']>>(async () => {
      await fs.mkdir(builtDir, { recursive: true });
      await fs.writeFile(builtScript, 'export default function () {}\n', 'utf8');
      return [];
    });

    const planData = await prepareRunPlan(
      {
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig(
          {
            script: {
              dir: './dist',
              buildCommand: 'npm run build',
              buildWorkingDir: './scripts',
              buildTimeout: '90s',
            },
          },
          tmpDir,
        ),
        historyStore: new HistoryStore(path.join(tmpDir, 'h-build')),
        timer,
      },
      {
        isTTY: () => true,
        searchSelectPrompt: (async <T,>(_msg: string, choices: ReadonlyArray<PromptChoice<T>>) =>
          choices[0].value) as DeployDependencies['searchSelectPrompt'],
        executeHooks: mockHooks,
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
      },
    );

    expect(planData.scriptPath).toBe(builtScript);
    expect(mockHooks).toHaveBeenCalledTimes(1);
    expect(mockHooks).toHaveBeenCalledWith(
      [
        {
          name: 'script-build',
          command: 'npm run build',
          workingDir: './scripts',
          timeout: '90s',
          continueOnError: false,
        },
      ],
      {
        namespace: 'perf',
        profile: 'preprod',
        phase: 'build',
      },
      {
        defaultWorkingDir: tmpDir,
      },
    );
    const labels = timer.getEntries().map((e) => e.label);
    expect(labels.indexOf('script.build')).toBeGreaterThanOrEqual(0);
    expect(labels.indexOf('script.build')).toBeLessThan(labels.indexOf('script.resolve'));

    // With skipBuild: true, buildCommand is not executed
    mockHooks.mockClear();
    await prepareRunPlan(
      {
        scriptArg: builtScript,
        cwd: tmpDir,
        skipBuild: true,
        loadedConfig: makeLoadedConfig(
          {
            script: { buildCommand: 'npm run build' },
          },
          tmpDir,
        ),
        historyStore: new HistoryStore(path.join(tmpDir, 'h-build-skip')),
      },
      {
        executeHooks: mockHooks,
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
      },
    );
    expect(mockHooks).not.toHaveBeenCalled();

    // With storage: 'local', buildCommand is also skipped
    await prepareRunPlan(
      {
        scriptArg: '/scripts/in-image.js',
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig(
          {
            script: { storage: 'local', buildCommand: 'npm run build' },
          },
          tmpDir,
        ),
        historyStore: new HistoryStore(path.join(tmpDir, 'h-build-local')),
      },
      {
        executeHooks: mockHooks,
      },
    );
    expect(mockHooks).not.toHaveBeenCalled();
  });

  test('executeRun does not run script.buildCommand twice on capacity retry', async () => {
    const client = makeMockClient();
    const mockHooks = jest.fn<NonNullable<DeployDependencies['executeHooks']>>(async () => []);
    let capAttempt = 0;

    const evalCap = jest.fn(async (): Promise<CapacityEvaluationResult> => {
      capAttempt += 1;
      const shouldBlock = capAttempt === 1;
      return {
        method: 'nodes+quotas',
        fits: !shouldBlock,
        shouldBlock,
        requestedPods: shouldBlock ? 12 : 4,
        maxPodsFittable: 6,
        singlePodFitsEligibleNode: true,
        podRequestCpuMillis: 1000,
        podRequestMemoryBytes: 1024 ** 3,
        podLimitCpuMillis: 2000,
        podLimitMemoryBytes: 2 * 1024 ** 3,
        eligibleNodeCount: 2,
        totalNodeCount: 2,
        nodeSummaries: [],
        quotaViolations: [],
        limitRangeViolations: [],
        activeTestRuns: [],
        warnings: [],
        reasons: shouldBlock ? ['Too many pods'] : [],
        alternatives: shouldBlock
          ? [
              {
                kind: 'reduce-tolerance',
                description: '--tolerance 2 → ~4 pods',
                suggestedTolerance: 2,
                resultingPods: 4,
              },
            ]
          : [],
      };
    });

    await executeRun(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig(
          {
            script: { buildCommand: 'npm run build' },
            auto: { confirm: false },
          },
          tmpDir,
        ),
        client,
        capabilities: makeMockCapabilities(),
        historyStore: new HistoryStore(path.join(tmpDir, 'h-retry-build')),
        smart: true,
        yes: false,
        outputStream: new PassThrough(),
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
        evaluateClusterCapacity: evalCap,
        executeHooks: mockHooks,
        isTTY: () => true,
        selectPrompt: (async <T,>(_msg: string, choices: ReadonlyArray<PromptChoice<T>>) =>
          choices[0].value) as DeployDependencies['selectPrompt'],
      },
    );

    expect(evalCap).toHaveBeenCalledTimes(2);
    expect(mockHooks).toHaveBeenCalledTimes(1);
    expect(mockHooks.mock.calls[0][1]).toMatchObject({ phase: 'build' });
  });

  test('executeCalibrate runs script.buildCommand before script discovery and respects skipBuild', async () => {
    const client = makeMockClient();
    const builtDir = path.join(tmpDir, 'dist-cal');
    const builtScript = path.join(builtDir, 'cal.js');
    const timer = new PhaseTimer();

    const mockHooks = jest.fn<NonNullable<DeployDependencies['executeHooks']>>(async () => {
      await fs.mkdir(builtDir, { recursive: true });
      await fs.writeFile(builtScript, 'export default function () {}\n', 'utf8');
      return [];
    });

    const mockWait = jest.fn(async (): Promise<WaitResult> => ({
      runName: 'cal-1',
      namespace: 'perf',
      stage: 'finished',
      exitCode: 0,
      result: 'passed',
      durationSec: 60,
      runners: [{ podName: 'cal-1-1-a', exitCode: 0, oomKilled: false, source: 'pod' }],
      expectedParallelism: 1,
      aggregated: {
        runnerCount: 1,
        pods: ['cal-1-1-a'],
        peakVUs: 5,
        totalVUsMax: 10,
        totalIterations: 50,
        totalDropped: 0,
        scenarios: {
          checkout: {
            scenario: 'checkout',
            iterations: 50,
            rate: 5,
            dropped: 0,
            iter: { avgMs: 500, medMs: 450, p95Ms: 800, p99Ms: 900, maxMs: 1000 },
            estimatedVUs: 3,
            runnerCount: 1,
          },
        },
        thresholdsFailedByPod: {},
        thresholdsFailed: [],
        aggregationNotes: [],
      },
      efficiency: null,
      logDiagnostics: [],
      cleanedUp: true,
      cleanupPolicy: 'always',
    }));

    await executeCalibrate(
      {
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig(
          {
            script: { dir: './dist-cal', buildCommand: 'npm run build' },
          },
          tmpDir,
        ),
        client,
        capabilities: makeMockCapabilities(),
        historyStore: new HistoryStore(path.join(tmpDir, 'h-cal-build')),
        yes: true,
        timer,
      },
      {
        isTTY: () => true,
        searchSelectPrompt: (async <T,>(_msg: string, choices: ReadonlyArray<PromptChoice<T>>) =>
          choices[0].value) as DeployDependencies['searchSelectPrompt'],
        executeHooks: mockHooks,
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder('calbuild1234'),
        waitForRun: mockWait as unknown as DeployDependencies['waitForRun'],
      },
    );

    expect(mockHooks).toHaveBeenCalledTimes(1);
    const labels = timer.getEntries().map((e) => e.label);
    expect(labels.indexOf('script.build')).toBeGreaterThanOrEqual(0);
    expect(labels.indexOf('script.build')).toBeLessThan(labels.indexOf('script.resolve'));

    // skipBuild skips buildCommand in calibrate
    mockHooks.mockClear();
    await executeCalibrate(
      {
        scriptArg: builtScript,
        cwd: tmpDir,
        skipBuild: true,
        loadedConfig: makeLoadedConfig(
          {
            script: { buildCommand: 'npm run build' },
          },
          tmpDir,
        ),
        client,
        capabilities: makeMockCapabilities(),
        historyStore: new HistoryStore(path.join(tmpDir, 'h-cal-skip')),
        yes: true,
      },
      {
        executeHooks: mockHooks,
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder('calskip12345'),
        waitForRun: mockWait as unknown as DeployDependencies['waitForRun'],
      },
    );
    expect(mockHooks).not.toHaveBeenCalled();
  });

  test('prepareRunPlan decouples config.parallelism between direct run and auto mode', async () => {
    const loadedConfig = makeLoadedConfig(
      {
        parallelism: 2,
        auto: { maxVUsPerPod: 500 },
      },
      tmpDir,
    );

    // Direct run (smart: false) uses config.parallelism = 2
    const directPlan = await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-par-direct')),
        smart: false,
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
      },
    );
    expect(directPlan.plan.smartEnabled).toBe(false);
    expect(directPlan.plan.parallelism).toBe(2);
    expect(directPlan.plan.parallelismSource).toBe('fixed');

    // Auto mode without CLI --parallelism ignores config.parallelism and computes pods automatically
    const autoPlan = await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-par-auto')),
        smart: true,
        iterationDuration: '10s', // 100 TPS * 10s * tol(3) = 3000 maxVUs -> 6 pods at 500 VUs/pod
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
      },
    );
    expect(autoPlan.plan.smartEnabled).toBe(true);
    expect(autoPlan.plan.parallelismSource).toBe('auto');
    expect(autoPlan.plan.parallelism).toBe(6);

    // Auto mode with explicit CLI --parallelism overrides pod count while keeping auto VU sizing
    const autoPinned = await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-par-pinned')),
        smart: true,
        parallelism: 4,
        iterationDuration: '10s',
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
      },
    );
    expect(autoPinned.plan.smartEnabled).toBe(true);
    expect(autoPinned.plan.parallelismSource).toBe('fixed');
    expect(autoPinned.plan.parallelism).toBe(4);
  });

  test('prepareRunPlan runs inspectScript, buildScriptArchive, and K8s capabilities + capacity prefetch concurrently', async () => {
    const started: string[] = [];
    let resolveInspect!: (val: K6InspectResult) => void;
    let resolveArchive!: (val: ArchiveInfo) => void;
    let resolveCaps!: (val: ClusterCapabilities) => void;
    let resolveNodes!: (val: k8s.V1Node[]) => void;

    const archivePath = path.join(tmpDir, 'probe-concurrent.tar');
    await fs.writeFile(archivePath, Buffer.alloc(1024, 1));
    createdTempArchives.push(archivePath);

    const inspectFn = jest.fn(() => {
      started.push('inspect');
      return new Promise<K6InspectResult>((resolve) => {
        resolveInspect = resolve;
      });
    });

    const archiveFn = jest.fn(() => {
      started.push('archive');
      return new Promise<ArchiveInfo>((resolve) => {
        resolveArchive = resolve;
      });
    });

    const detectCapsFn = jest.fn(() => {
      started.push('caps');
      return new Promise<ClusterCapabilities>((resolve) => {
        resolveCaps = resolve;
      });
    });

    const client = makeMockClient({
      listNodes: jest.fn(() => {
        started.push('listNodes');
        return new Promise<k8s.V1Node[]>((resolve) => {
          resolveNodes = resolve;
        });
      }),
    });

    const timer = new PhaseTimer();
    const planPromise = prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig({}, tmpDir),
        client,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-concurrent')),
        timer,
      },
      {
        inspectScript: inspectFn,
        buildScriptArchive: archiveFn,
        detectClusterCapabilities: detectCapsFn,
      },
    );

    // Wait a tick for script.resolve to complete and Step 3 branches to launch
    await new Promise((resolve) => setImmediate(resolve));

    // All three tasks must be in flight simultaneously before any resolves
    expect(started).toEqual(expect.arrayContaining(['inspect', 'archive', 'caps']));

    // Resolving capabilities immediately kicks off capacity prefetch while inspect & archive are still pending
    resolveCaps(makeMockCapabilities());
    await new Promise((resolve) => setImmediate(resolve));

    expect(started).toContain('listNodes');
    expect(client.listTestRuns).toHaveBeenCalledTimes(1);
    expect(client.listAllPods).toHaveBeenCalledTimes(1);
    expect(client.listResourceQuotas).toHaveBeenCalledTimes(1);
    expect(client.listLimitRanges).toHaveBeenCalledTimes(1);

    // Now finish remaining tasks
    resolveNodes([
      {
        metadata: { name: 'node-1', labels: {} },
        spec: { unschedulable: false },
        status: {
          conditions: [{ type: 'Ready', status: 'True' }],
          allocatable: { cpu: '8', memory: '16Gi', pods: '110' },
        },
      },
    ]);
    resolveInspect(makeInspectResult());
    resolveArchive({
      archivePath,
      archiveFilename: path.basename(archivePath),
      archiveSize: 1024,
      scriptPath,
      scriptFilename: 'checkout.js',
      codeHash: 'codeconcurrent1',
      optionsHash: 'optconcurrent1',
      hasSetup: false,
      hasTeardown: false,
      usesOpenWithoutSharedArray: false,
    });

    const planData = await planPromise;

    expect(planData.capacity?.fits).toBe(true);
    expect(planData.capabilities?.canListNodes).toBe(true);
    // Capacity snapshot was prefetched once and reused in Step 7 (no duplicate API calls)
    expect(client.listTestRuns).toHaveBeenCalledTimes(1);
    expect(client.listNodes).toHaveBeenCalledTimes(1);
    expect(client.listAllPods).toHaveBeenCalledTimes(1);
    expect(client.listResourceQuotas).toHaveBeenCalledTimes(1);
    expect(client.listLimitRanges).toHaveBeenCalledTimes(1);
    // Probe archive temp file cleaned up
    expect(existsSync(archivePath)).toBe(false);

    const labels = timer.getEntries().map((e) => e.label);
    expect(labels).toContain('k8s.capacity.fetch');
    expect(labels).toContain('k8s.capacity');
  });

  test('prepareRunPlan cleans up probe archive even if inspectScript rejects in parallel', async () => {
    const archivePath = path.join(tmpDir, 'probe-cleanup-on-err.tar');
    await fs.writeFile(archivePath, Buffer.alloc(512, 1));
    createdTempArchives.push(archivePath);

    await expect(
      prepareRunPlan(
        {
          scriptArg: scriptPath,
          cwd: tmpDir,
          loadedConfig: makeLoadedConfig({}, tmpDir),
          historyStore: new HistoryStore(path.join(tmpDir, 'h-err-cleanup')),
        },
        {
          inspectScript: jest.fn(async () => {
            throw new Error('bad syntax');
          }),
          buildScriptArchive: jest.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
            return {
              archivePath,
              archiveFilename: path.basename(archivePath),
              archiveSize: 512,
              scriptPath,
              scriptFilename: 'checkout.js',
              codeHash: 'errhash1',
              optionsHash: 'erropt1',
              hasSetup: false,
              hasTeardown: false,
              usesOpenWithoutSharedArray: false,
            };
          }),
        },
      ),
    ).rejects.toThrow('bad syntax');

    expect(existsSync(archivePath)).toBe(false);
  });

  test('prepareRunPlan with degradeOfflineOnClusterError degrades gracefully without re-running inspectScript', async () => {
    const inspectFn = jest.fn(async () => makeInspectResult());
    const archiveFn = makeFakeArchiveBuilder();
    const client = makeMockClient();

    // Case 1: detectClusterCapabilities throws a ClusterError
    const degradedFromCapsErr = await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig({}, tmpDir),
        client,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-degrade-1')),
        smart: true,
        degradeOfflineOnClusterError: true,
      },
      {
        inspectScript: inspectFn,
        buildScriptArchive: archiveFn,
        detectClusterCapabilities: jest.fn(async () => {
          throw new ClusterError('ECONNREFUSED 127.0.0.1:6443');
        }),
      },
    );

    expect(inspectFn).toHaveBeenCalledTimes(1);
    expect(archiveFn).toHaveBeenCalledTimes(1);
    expect(degradedFromCapsErr.capacity).toBeNull();
    expect(degradedFromCapsErr.capabilities).toBeUndefined();
    expect(
      degradedFromCapsErr.warnings.some((w) =>
        w.includes('Could not connect to cluster (ECONNREFUSED 127.0.0.1:6443)'),
      ),
    ).toBe(true);

    // Case 2: all capabilities false + connectivity probe throws
    inspectFn.mockClear();
    const unreachableClient = makeMockClient({
      listTestRuns: jest.fn(async () => {
        throw new ClusterError('dial tcp: i/o timeout');
      }),
    });
    const allFalseCaps = makeMockCapabilities({
      canManageTestRuns: false,
      canManageConfigMaps: false,
      canManageSecrets: false,
      canManagePVCs: false,
      canManagePods: false,
      canDeleteJobs: false,
      canReadPodsLogs: false,
      canListNodes: false,
      canListAllPods: false,
      canReadResourceQuotas: false,
      canReadLimitRanges: false,
      canReadEvents: false,
      canProxyPods: false,
      canReadPodMetrics: false,
      canReadCRD: false,
      crdInstalled: false,
      supportsSpecArgs: false,
      supportsDisableInitializer: false,
      metricsServerAvailable: false,
    });

    const degradedFromProbe = await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig({}, tmpDir),
        client: unreachableClient,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-degrade-2')),
        smart: true,
        degradeOfflineOnClusterError: true,
      },
      {
        inspectScript: inspectFn,
        buildScriptArchive: makeFakeArchiveBuilder(),
        detectClusterCapabilities: jest.fn(async () => allFalseCaps),
      },
    );

    expect(inspectFn).toHaveBeenCalledTimes(1);
    expect(unreachableClient.listTestRuns).toHaveBeenCalledWith('perf', undefined, { limit: 1 });
    expect(degradedFromProbe.capacity).toBeNull();
    expect(degradedFromProbe.capabilities).toBeUndefined();
    expect(
      degradedFromProbe.warnings.some((w) =>
        w.includes('Could not connect to cluster (dial tcp: i/o timeout)'),
      ),
    ).toBe(true);
  });

  test('prepareRunPlan shows TTY spinner only in interactive table info mode and suppresses it in verbose/quiet/structured modes', async () => {
    const makeTTYStream = () => {
      const stream = new PassThrough() as PassThrough & { isTTY?: boolean };
      stream.isTTY = true;
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      return { stream, text: () => Buffer.concat(chunks).toString('utf8') };
    };

    // Active in TTY + info + table
    configureLogger({ stream: new PassThrough(), level: 'info', outputFormat: 'table', noColor: true });
    const ttyInfo = makeTTYStream();
    await prepareRunPlan(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig({}, tmpDir),
        historyStore: new HistoryStore(path.join(tmpDir, 'h-spin-1')),
        outputStream: ttyInfo.stream,
      },
      {
        isTTY: () => true,
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
      },
    );
    expect(ttyInfo.text()).toContain('Inspecting script...');
    expect(ttyInfo.text().endsWith('\r\x1b[2K')).toBe(true);

    // Suppressed in verbose (-v), quiet (-q), and structured (-o json) modes
    for (const cfg of [
      { level: 'debug' as const, outputFormat: 'table' as const },
      { level: 'error' as const, outputFormat: 'table' as const },
      { level: 'info' as const, outputFormat: 'json' as const },
    ]) {
      configureLogger({ stream: new PassThrough(), ...cfg, noColor: true });
      const ttySuppressed = makeTTYStream();
      await prepareRunPlan(
        {
          scriptArg: scriptPath,
          cwd: tmpDir,
          loadedConfig: makeLoadedConfig({}, tmpDir),
          historyStore: new HistoryStore(path.join(tmpDir, `h-spin-${cfg.level}-${cfg.outputFormat}`)),
          outputStream: ttySuppressed.stream,
        },
        {
          isTTY: () => true,
          inspectScript: jest.fn(async () => makeInspectResult()),
          buildScriptArchive: makeFakeArchiveBuilder(),
        },
      );
      expect(ttySuppressed.text()).toBe('');
    }
  });

  test('executeRun preserves detected capabilities across capacity retry and forwards them to final manifest and waitForRun', async () => {
    const client = makeMockClient();
    const detectedCaps = makeMockCapabilities({ supportsSpecArgs: false });
    const detectCapsFn = jest.fn(async () => detectedCaps);
    const mockWait = jest.fn<NonNullable<DeployDependencies['waitForRun']>>(async (): Promise<WaitResult> => ({
      runName: 'cap-retry-run',
      namespace: 'perf',
      stage: 'finished',
      exitCode: 0,
      result: 'passed',
      durationSec: 10,
      runners: [{ podName: 'cap-retry-run-1-a', exitCode: 0, oomKilled: false, source: 'pod' }],
      expectedParallelism: 1,
      aggregated: null,
      efficiency: null,
      logDiagnostics: [],
      cleanedUp: true,
      cleanupPolicy: 'on-success',
    }));

    let capAttempt = 0;
    const evalCap = jest.fn(async (): Promise<CapacityEvaluationResult> => {
      capAttempt += 1;
      const shouldBlock = capAttempt === 1;
      return {
        method: 'nodes+quotas',
        fits: !shouldBlock,
        shouldBlock,
        requestedPods: shouldBlock ? 12 : 4,
        maxPodsFittable: 6,
        singlePodFitsEligibleNode: true,
        podRequestCpuMillis: 1000,
        podRequestMemoryBytes: 1024 ** 3,
        podLimitCpuMillis: 2000,
        podLimitMemoryBytes: 2 * 1024 ** 3,
        eligibleNodeCount: 2,
        totalNodeCount: 2,
        nodeSummaries: [],
        quotaViolations: [],
        limitRangeViolations: [],
        activeTestRuns: [],
        warnings: [],
        reasons: shouldBlock ? ['Too many pods'] : [],
        alternatives: shouldBlock
          ? [
              {
                kind: 'reduce-tolerance',
                description: '--tolerance 2 → ~4 pods',
                suggestedTolerance: 2,
                resultingPods: 4,
              },
            ]
          : [],
      };
    });

    await executeRun(
      {
        scriptArg: scriptPath,
        cwd: tmpDir,
        loadedConfig: makeLoadedConfig({ auto: { confirm: false } }, tmpDir),
        client,
        historyStore: new HistoryStore(path.join(tmpDir, 'h-cap-retain')),
        runName: 'cap-retry-run',
        smart: true,
        wait: true,
        yes: false,
        outputStream: new PassThrough(),
      },
      {
        inspectScript: jest.fn(async () => makeInspectResult()),
        buildScriptArchive: makeFakeArchiveBuilder(),
        detectClusterCapabilities: detectCapsFn,
        evaluateClusterCapacity: evalCap,
        waitForRun: mockWait as unknown as DeployDependencies['waitForRun'],
        isTTY: () => true,
        selectPrompt: (async <T,>(_msg: string, choices: ReadonlyArray<PromptChoice<T>>) =>
          choices[0].value) as DeployDependencies['selectPrompt'],
      },
    );

    // Capabilities detected only once across initial attempt + capacity retry
    expect(detectCapsFn).toHaveBeenCalledTimes(1);
    expect(evalCap).toHaveBeenCalledTimes(2);
    // Final manifest reflects supportsSpecArgs: false (uses spec.arguments instead of spec.args)
    const createdManifest = (client.createTestRun as jest.Mock).mock.calls[0][0] as TestRunResource;
    expect(createdManifest.spec.args).toBeUndefined();
    // waitForRun receives detected capabilities
    expect(mockWait.mock.calls[0][2]).toMatchObject({ capabilities: detectedCaps });
  });
});

describe('runs list, logs, status, and efficiency formatter smoke checks', () => {
  test('listRuns sorts by creationTimestamp desc, marks isMine, and filters by --mine/--stage/--label', async () => {
    const runs: TestRunResource[] = [
      {
        apiVersion: 'k6.io/v1alpha1',
        kind: 'TestRun',
        metadata: {
          name: 'r-old',
          namespace: 'perf',
          creationTimestamp: '2026-12-09T09:00:00Z',
          labels: { [LABEL_MANAGED_BY]: MANAGED_BY_VALUE, [LABEL_USER]: 'alice', env: 'stg' },
        },
        spec: { parallelism: 2, script: {} },
        status: { stage: 'finished' },
      },
      {
        apiVersion: 'k6.io/v1alpha1',
        kind: 'TestRun',
        metadata: {
          name: 'r-new',
          namespace: 'perf',
          creationTimestamp: '2026-12-09T11:00:00Z',
          labels: { [LABEL_MANAGED_BY]: MANAGED_BY_VALUE, [LABEL_USER]: 'bob', env: 'stg' },
        },
        spec: { parallelism: 4, script: {} },
        status: { stage: 'started' },
      },
    ];

    const listClient = { listTestRuns: jest.fn(async () => runs) };
    const all = await listRuns(listClient, { namespace: 'perf', currentUser: 'alice' });
    expect(all.map((r) => r.name)).toEqual(['r-new', 'r-old']);
    expect(all[0].isMine).toBe(false);
    expect(all[1].isMine).toBe(true);

    const mineFinished = await listRuns(listClient, {
      namespace: 'perf',
      currentUser: 'alice',
      mine: true,
      stage: 'finished',
      labels: { env: 'stg' },
    });
    expect(mineFinished.map((r) => r.name)).toEqual(['r-old']);
  });

  test('fetchOrStreamLogs filters by --runner and --grep, prefixes short pod name, and rejects invalid regex', async () => {
    setColorEnabled(false);
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));

    const logsClient = {
      listPodsForRun: jest.fn(async (): Promise<k8s.V1Pod[]> => [
        {
          metadata: { name: 'myrun-1-aaa', labels: { runner: 'true', 'job-name': 'myrun-1' } },
          status: { phase: 'Running' },
        },
        {
          metadata: { name: 'myrun-2-bbb', labels: { runner: 'true', 'job-name': 'myrun-2' } },
          status: { phase: 'Running' },
        },
      ]),
      getPodLogs: jest.fn(async () => 'info line\nERROR timeout on /checkout\n'),
      streamPodLogs: jest.fn(async () => new AbortController()),
      getTestRun: jest.fn(async () => null),
    };

    const res = await fetchOrStreamLogs(logsClient, {
      runName: 'myrun',
      namespace: 'perf',
      runner: 2,
      grep: 'ERROR',
      stdout: out,
    });

    expect(res.podsAttached).toEqual(['myrun-2-bbb']);
    expect(res.linesEmitted).toBe(1);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('[2-bbb] ERROR timeout on /checkout\n');

    await expect(
      fetchOrStreamLogs(logsClient, {
        runName: 'myrun',
        namespace: 'perf',
        grep: '[invalid',
      }),
    ).rejects.toThrow(ValidationError);
  });

  test('fetchOrStreamLogs --follow dynamically attaches to pods created later and stops once TestRun finishes', async () => {
    setColorEnabled(false);
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));

    let pollCount = 0;
    const dynamicClient = {
      getTestRun: jest.fn(async (): Promise<TestRunResource> => ({
        apiVersion: 'k6.io/v1alpha1',
        kind: 'TestRun',
        metadata: { name: 'dynrun', namespace: 'perf' },
        spec: { parallelism: 1, script: {} },
        status: { stage: pollCount >= 2 ? 'finished' : 'started' },
      })),
      listPodsForRun: jest.fn(async (): Promise<k8s.V1Pod[]> => {
        pollCount += 1;
        if (pollCount === 1) {
          return [{ metadata: { name: 'dynrun-initializer-a' }, status: { phase: 'Running' } }];
        }
        return [
          { metadata: { name: 'dynrun-initializer-a' }, status: { phase: 'Succeeded' } },
          {
            metadata: { name: 'dynrun-1-bbb', labels: { runner: 'true' } },
            spec: { containers: [{ name: 'k6' }] },
            status: { phase: 'Running' },
          },
        ];
      }),
      getPodLogs: jest.fn(async () => ''),
      streamPodLogs: jest.fn(
        async (
          podName: string,
          _ns: string,
          _container: string | undefined,
          writable: NodeJS.WritableStream,
        ) => {
          queueMicrotask(() => {
            writable.write(`hello from ${podName}\n`);
            writable.end();
          });
          return new AbortController();
        },
      ),
    };

    const res = await fetchOrStreamLogs(dynamicClient, {
      runName: 'dynrun',
      namespace: 'perf',
      follow: true,
      pollIntervalMs: 15,
      stdout: out,
    });

    expect(res.podsAttached).toEqual(['dynrun-initializer-a', 'dynrun-1-bbb']);
    const text = Buffer.concat(chunks).toString('utf8');
    expect(text).toContain('[initializer-a] hello from dynrun-initializer-a\n');
    expect(text).toContain('[1-bbb] hello from dynrun-1-bbb\n');
  });

  test('collectRunStatus gathers pods and Warning events and formatEfficiencyReport renders sections', async () => {
    const run: TestRunResource = {
      apiVersion: 'k6.io/v1alpha1',
      kind: 'TestRun',
      metadata: { name: 'r1', namespace: 'perf', labels: { [LABEL_USER]: 'alice' } },
      spec: { parallelism: 1, script: {} },
      status: { stage: 'created' },
    };

    const report = await collectRunStatus(
      {
        getTestRun: jest.fn(async () => run),
        listPodsForRun: jest.fn(async (): Promise<k8s.V1Pod[]> => [
          {
            metadata: { name: 'r1-1-aaa', labels: { runner: 'true' } },
            spec: { nodeName: 'node-a', containers: [{ name: 'k6' }] },
            status: { phase: 'Pending' },
          },
        ]),
        listEvents: jest.fn(async (): Promise<k8s.CoreV1Event[]> => [
          {
            metadata: { name: 'ev-warn-1' },
            type: 'Warning',
            reason: 'FailedScheduling',
            message: 'Insufficient memory',
            involvedObject: { name: 'r1-1-aaa' },
            count: 2,
          },
        ]),
      },
      {} as k8s.KubeConfig,
      { run, namespace: 'perf', capabilities: { canProxyPods: false, canReadEvents: true } },
    );

    expect(report.pods).toHaveLength(1);
    expect(report.warningEvents).toHaveLength(1);
    expect(report.warningEvents[0].reason).toBe('FailedScheduling');

    const effText = formatEfficiencyReport(
      {
        globalPeakVUs: 980,
        globalPlannedMaxVUs: 2250,
        globalUtilizationPct: 43.6,
        scenarios: [
          {
            name: 'checkout',
            plannedMaxVUs: 630,
            plannedPreAllocatedVUs: 186,
            estimatedVUs: 598,
            utilizationPct: 94.9,
            iterations: 1000,
            dropped: 0,
            status: 'near_ceiling',
            recommendedTolerance: 4,
          },
        ],
        pods: { peakCpuPct: 38, peakMemoryPct: 52, assessment: 'oversized' },
        diagnosis: {
          category: 'healthy',
          reliable: true,
          summary: 'OK',
          reasons: [],
        },
        recommendations: ['checkout: aumentar --tolerance a 4'],
      },
      true,
    );

    expect(effText).toContain('Eficiencia del generador de carga');
    expect(effText).toContain('cerca del techo');
    expect(effText).toContain('sobredimensionados');
    expect(effText).toContain('guardado en el historial; el próximo k6ctl auto run lo usará');
  });
});
