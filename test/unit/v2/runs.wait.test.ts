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

import { K6ctlConfigSchema } from '../../../src/core/config/schema';
import { ExitCode } from '../../../src/core/errors';
import {
  LABEL_SCRIPT,
  type TestRunResource,
} from '../../../src/core/k8s/types';
import type { WatchLike } from '../../../src/core/k8s/watch';
import { HistoryStore } from '../../../src/core/smart/history';
import { calculateSmartPlan } from '../../../src/core/smart/model';
import { configureLogger } from '../../../src/ui/logger';

const mockStopRunnerGracefully = jest.fn<
  (kc: k8s.KubeConfig, namespace: string, podName: string, timeoutMs?: number) => Promise<boolean>
>();
const mockGetRunnerStatus = jest.fn<
  (kc: k8s.KubeConfig, namespace: string, podName: string, timeoutMs?: number) => Promise<unknown>
>();

jest.mock('../../../src/core/k8s/proxy', () => ({
  stopRunnerGracefully: (
    kc: k8s.KubeConfig,
    namespace: string,
    podName: string,
    timeoutMs?: number,
  ) => mockStopRunnerGracefully(kc, namespace, podName, timeoutMs),
  getRunnerStatus: (
    kc: k8s.KubeConfig,
    namespace: string,
    podName: string,
    timeoutMs?: number,
  ) => mockGetRunnerStatus(kc, namespace, podName, timeoutMs),
}));

import {
  detectEarlyFailure,
  extractRunnerOutcomes,
  waitForRun,
  type WaitRunClient,
} from '../../../src/core/runs/wait';

function makeDefaultConfig() {
  return K6ctlConfigSchema.parse({
    namespace: 'perf',
    output: {
      dashboardUrlTemplate:
        'https://grafana.local/d/k6?run={{name}}&ns={{namespace}}&script={{script}}&from={{startMs}}&to={{endMs}}',
    },
  });
}

function makeRun(
  name: string,
  stage: string,
  parallelism = 2,
): TestRunResource {
  return {
    apiVersion: 'k6.io/v1alpha1',
    kind: 'TestRun',
    metadata: {
      name,
      namespace: 'perf',
      resourceVersion: '10',
      labels: { [LABEL_SCRIPT]: 'checkout.js' },
    },
    spec: {
      parallelism,
      script: { configMap: { name: `${name}-script`, file: 'archive.tar' } },
    },
    status: { stage },
  };
}

function makeTerminatedRunnerPod(
  name: string,
  exitCode: number,
  reason = 'Completed',
  jobName?: string,
): k8s.V1Pod {
  return {
    metadata: {
      name,
      namespace: 'perf',
      labels: {
        runner: 'true',
        ...(jobName ? { 'job-name': jobName } : {}),
      },
    },
    spec: {
      containers: [
        {
          name: 'k6',
          resources: {
            requests: { cpu: '1', memory: '512Mi' },
            limits: { cpu: '2', memory: '1Gi' },
          },
        },
      ],
    },
    status: {
      phase: exitCode === 0 ? 'Succeeded' : 'Failed',
      containerStatuses: [
        {
          name: 'k6',
          ready: false,
          restartCount: 0,
          image: 'grafana/k6:latest',
          imageID: '',
          state: {
            terminated: {
              exitCode,
              reason,
            },
          },
        },
      ],
    },
  };
}

function makeSummaryLog(opts: {
  vusMax?: number;
  iterations?: number;
  rate?: number;
  avgMs?: number;
  p95Ms?: number;
  dropped?: number;
  thresholdsFailed?: string[];
} = {}): string {
  const payload = {
    v: 1,
    vus: { min: 1, max: opts.vusMax ?? 40, value: opts.vusMax ?? 40 },
    vus_max: { min: 100, max: 100, value: 100 },
    scenarios: {
      checkout: {
        iter: {
          avg: opts.avgMs ?? 1200,
          med: opts.avgMs ?? 1100,
          p95: opts.p95Ms ?? 1800,
          p99: 2100,
          max: 2400,
        },
        iterations: opts.iterations ?? 500,
        rate: opts.rate ?? 25,
        dropped: opts.dropped ?? 0,
      },
    },
    ...(opts.thresholdsFailed ? { thresholdsFailed: opts.thresholdsFailed } : {}),
  };
  return `time="2026-12-09T10:00:00Z" level=info msg="done"\nK6CTL_SUMMARY ${JSON.stringify(payload)}\n`;
}

function makeBaseWaitClient(overrides: Partial<WaitRunClient> = {}): WaitRunClient {
  return {
    getTestRun: jest.fn<WaitRunClient['getTestRun']>(async () => makeRun('checkout-a1b2', 'finished', 2)),
    deleteTestRun: jest.fn<WaitRunClient['deleteTestRun']>(async () => true),
    patchTestRunAnnotations: jest.fn<WaitRunClient['patchTestRunAnnotations']>(async () =>
      makeRun('checkout-a1b2', 'stopped', 2),
    ),
    listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => []),
    listJobsForRun: jest.fn<WaitRunClient['listJobsForRun']>(async () => []),
    deleteJob: jest.fn<WaitRunClient['deleteJob']>(async () => true),
    listEvents: jest.fn<WaitRunClient['listEvents']>(async () => []),
    getPodLogs: jest.fn<WaitRunClient['getPodLogs']>(async () => ''),
    streamPodLogs: jest.fn<WaitRunClient['streamPodLogs']>(async () => new AbortController()),
    getPodMetrics: jest.fn<WaitRunClient['getPodMetrics']>(async () => []),
    ...overrides,
  };
}

describe('runs wait: extractRunnerOutcomes & detectEarlyFailure (§8.1)', () => {
  test('extractRunnerOutcomes reads pod terminated exit codes, detects OOMKilled, and falls back to Jobs for GCd pods', () => {
    const pods: k8s.V1Pod[] = [
      makeTerminatedRunnerPod('run-1-aaa', 0, 'Completed', 'run-1'),
      makeTerminatedRunnerPod('run-2-bbb', 137, 'OOMKilled', 'run-2'),
    ];
    const jobs: k8s.V1Job[] = [
      { metadata: { name: 'run-initializer' }, status: { succeeded: 1 } },
      { metadata: { name: 'run-1', labels: { runner: 'true' } }, status: { succeeded: 1 } },
      { metadata: { name: 'run-2', labels: { runner: 'true' } }, status: { failed: 1 } },
      // Pod for run-3 was already GC'd; should fall back to Job status
      { metadata: { name: 'run-3', labels: { runner: 'true' } }, status: { succeeded: 1 } },
      // Pod for run-4 was GC'd after Job failed
      { metadata: { name: 'run-4', labels: { runner: 'true' } }, status: { failed: 1 } },
    ];

    const outcomes = extractRunnerOutcomes(pods, jobs, 4);
    expect(outcomes).toHaveLength(4);

    const byName = new Map(outcomes.map((o) => [o.podName, o]));
    expect(byName.get('run-1-aaa')).toMatchObject({ exitCode: 0, oomKilled: false, source: 'pod' });
    expect(byName.get('run-2-bbb')).toMatchObject({ exitCode: 137, oomKilled: true, source: 'pod' });
    expect(byName.get('run-3')).toMatchObject({ exitCode: 0, oomKilled: false, source: 'job' });
    expect(byName.get('run-4')).toMatchObject({ exitCode: 1, oomKilled: false, source: 'job' });
  });

  test('detectEarlyFailure catches ImagePullBackOff, CrashLoopBackOff, OOMKilled, and failed initializer', () => {
    const imgPullPod: k8s.V1Pod = {
      metadata: { name: 'run-1-abc', labels: { runner: 'true' } },
      status: {
        phase: 'Pending',
        containerStatuses: [
          {
            name: 'k6',
            ready: false,
            restartCount: 0,
            image: 'bad/image:nope',
            imageID: '',
            state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image' } },
          },
        ],
      },
    };
    const r1 = detectEarlyFailure([imgPullPod], [], 'created', 10, 180);
    expect(r1.failed).toBe(true);
    expect(r1.fatal).toBe(true);
    expect(r1.code).toBe(ExitCode.ERROR);
    expect(r1.reason).toContain('ImagePullBackOff');

    const initFailedPod: k8s.V1Pod = {
      metadata: { name: 'run-initializer-xyz' },
      status: { phase: 'Failed', message: 'script syntax error' },
    };
    const r2 = detectEarlyFailure([initFailedPod], [], 'initialization', 12, 180);
    expect(r2.failed).toBe(true);
    expect(r2.reason).toContain('initializer');

    const oomPod = makeTerminatedRunnerPod('run-1-oom', 137, 'OOMKilled');
    const r3 = detectEarlyFailure([oomPod], [], 'started', 30, 180);
    expect(r3.failed).toBe(true);
    expect(r3.code).toBe(ExitCode.OOM_KILLED);
  });

  test('detectEarlyFailure catches persistent FailedScheduling (> 15s) and ignores transient (< 15s)', () => {
    const now = Date.parse('2026-12-09T12:00:30Z');
    const transientEvent: k8s.CoreV1Event = {
      metadata: { name: 'ev-1' },
      type: 'Warning',
      reason: 'FailedScheduling',
      message: '0/3 nodes are available: insufficient cpu',
      involvedObject: { name: 'run-1-abc' },
      firstTimestamp: new Date('2026-12-09T12:00:22Z'),
      lastTimestamp: new Date('2026-12-09T12:00:29Z'),
    };
    expect(
      detectEarlyFailure([], [transientEvent], 'created', 8, 180, {
        runName: 'run',
        nowMs: now,
      }).failed,
    ).toBe(false);

    const persistentEvent: k8s.CoreV1Event = {
      metadata: { name: 'ev-2' },
      type: 'Warning',
      reason: 'FailedScheduling',
      message: '0/3 nodes are available: insufficient cpu',
      involvedObject: { name: 'run-1-abc' },
      firstTimestamp: new Date('2026-12-09T12:00:05Z'),
      lastTimestamp: new Date('2026-12-09T12:00:28Z'),
    };
    const res = detectEarlyFailure([], [persistentEvent], 'created', 25, 180, {
      runName: 'run',
      nowMs: now,
    });
    expect(res.failed).toBe(true);
    expect(res.code).toBe(ExitCode.ERROR);
    expect(res.reason).toContain('FailedScheduling');
  });

  test('detectEarlyFailure catches startupTimeout in initialization and diagnoses >45 char names (B11)', () => {
    const longName = 'a'.repeat(50);
    const res = detectEarlyFailure([], [], 'initialization', 185, 180, {
      runName: longName,
    });
    expect(res.failed).toBe(true);
    expect(res.code).toBe(ExitCode.TIMEOUT);
    expect(res.reason).toContain('45');
    expect(res.reason).toContain('initializer');
  });
});

describe('runs waitForRun lifecycle (§8.2, §8.3, §8.4)', () => {
  const dummyKc = {} as k8s.KubeConfig;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-wait-test-'));
    mockStopRunnerGracefully.mockReset();
    mockGetRunnerStatus.mockReset();
    const silent = new PassThrough();
    configureLogger({ stream: silent, level: 'info', noColor: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    configureLogger({ stream: process.stderr, level: 'info', noColor: false });
  });

  test('enforces strict §8.2 finalization order: read pods/logs -> postRun hook (with temp summary JSON) -> cleanup on-success', async () => {
    const eventsOrder: string[] = [];
    const hookMarkerFile = path.join(tmpDir, 'hook-saw.json');

    const pod1 = makeTerminatedRunnerPod('checkout-a1b2-1-aaa', 0, 'Completed', 'checkout-a1b2-1');
    const pod2 = makeTerminatedRunnerPod('checkout-a1b2-2-bbb', 0, 'Completed', 'checkout-a1b2-2');

    const deleteMarkerFile = path.join(tmpDir, 'delete-happened.flag');
    const client = makeBaseWaitClient({
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => {
        eventsOrder.push('listPods');
        return [pod1, pod2];
      }),
      listJobsForRun: jest.fn<WaitRunClient['listJobsForRun']>(async () => {
        eventsOrder.push('listJobs');
        return [];
      }),
      getPodLogs: jest.fn<WaitRunClient['getPodLogs']>(async () => {
        eventsOrder.push('getPodLogs');
        return makeSummaryLog({ vusMax: 30, iterations: 200, rate: 10 });
      }),
      deleteTestRun: jest.fn<WaitRunClient['deleteTestRun']>(async () => {
        eventsOrder.push('deleteTestRun');
        await fs.writeFile(deleteMarkerFile, 'deleted', 'utf8');
        return true;
      }),
    });

    const historyDir = path.join(tmpDir, 'history');
    const historyStore = new HistoryStore(historyDir);
    const smartPlan = calculateSmartPlan({
      inspect: {
        scenarios: {
          checkout: {
            executor: 'constant-arrival-rate',
            rate: 20,
            timeUnit: '1s',
            duration: '60s',
            preAllocatedVUs: 10,
            maxVUs: 50,
          },
        },
      },
      smartEnabled: true,
      parallelism: 2,
    });

    // Hook reads K6CTL_SUMMARY_FILE, writes summaryFile path & parsed content to marker, and verifies deleteTestRun has NOT happened yet
    const hookScript = `node -e 'const fs=require("fs"); const p=process.env.K6CTL_SUMMARY_FILE; const data=JSON.parse(fs.readFileSync(p,"utf8")); const deletedBeforeHook=fs.existsSync(process.argv[2]); fs.writeFileSync(process.argv[1], JSON.stringify({ summaryFile: p, runName: data.runName, exitCode: data.exitCode, result: process.env.K6CTL_RESULT, hookExit: process.env.K6CTL_EXIT_CODE, deletedBeforeHook }));' ${JSON.stringify(hookMarkerFile)} ${JSON.stringify(deleteMarkerFile)}`;

    const res = await waitForRun(client, dummyKc, {
      run: makeRun('checkout-a1b2', 'finished', 2),
      namespace: 'perf',
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'on-success',
      hooks: [{ name: 'verify-summary', command: hookScript, timeout: '10s' }],
      hookContextBase: {
        scriptPath: '/repo/checkout.js',
        namespace: 'perf',
        parallelism: 2,
        profile: 'preprod',
      },
      historyStore,
      smartPlan,
      codeHash: 'abc123456789',
      profileKey: 'preprod',
      activeRunContext: 'prod-ctx',
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    expect(res.exitCode).toBe(ExitCode.OK);
    expect(res.result).toBe('passed');
    expect(res.cleanedUp).toBe(true);
    expect(res.savedToHistory).toBe(true);
    expect(res.aggregated?.totalIterations).toBe(400);
    expect(res.efficiency).not.toBeNull();
    expect(res.dashboardUrl).toContain('run=checkout-a1b2');
    expect(res.dashboardUrl).toContain('ns=perf');

    // Verify postRun hook ran BEFORE cleanup and received valid K6CTL_SUMMARY_FILE
    const hookSaw = JSON.parse(await fs.readFile(hookMarkerFile, 'utf8'));
    expect(hookSaw.runName).toBe('checkout-a1b2');
    expect(hookSaw.exitCode).toBe(0);
    expect(hookSaw.result).toBe('passed');
    expect(hookSaw.hookExit).toBe('0');
    expect(hookSaw.deletedBeforeHook).toBe(false);
    expect(existsSync(deleteMarkerFile)).toBe(true);

    // Verify temp summary JSON file was cleaned up after postRun
    expect(existsSync(hookSaw.summaryFile)).toBe(false);

    // Verify deleteTestRun occurred strictly AFTER listPods / listJobs / getPodLogs
    const deleteIdx = eventsOrder.indexOf('deleteTestRun');
    expect(deleteIdx).toBeGreaterThan(eventsOrder.indexOf('listPods'));
    expect(deleteIdx).toBeGreaterThan(eventsOrder.indexOf('getPodLogs'));

    // Verify history was persisted
    const stored = await historyStore.get({
      codeHash: 'abc123456789',
      context: 'prod-ctx',
      namespace: 'perf',
      profileKey: 'preprod',
    });
    expect(stored?.runs).toHaveLength(1);
    expect(stored?.runs[0].exitCode).toBe(0);
  });

  test('stage=finished with exit 99 preserves resources on cleanupPolicy=on-success and propagates exit 99', async () => {
    const client = makeBaseWaitClient({
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => [
        makeTerminatedRunnerPod('checkout-a1b2-1-aaa', 0, 'Completed'),
        makeTerminatedRunnerPod('checkout-a1b2-2-bbb', 99, 'Error'),
      ]),
      getPodLogs: jest.fn<WaitRunClient['getPodLogs']>(async () =>
        makeSummaryLog({ thresholdsFailed: ['http_req_duration: p(95)<500'] }),
      ),
    });

    const res = await waitForRun(client, dummyKc, {
      run: makeRun('checkout-a1b2', 'finished', 2),
      namespace: 'perf',
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'on-success',
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    expect(res.exitCode).toBe(ExitCode.THRESHOLDS_FAILED);
    expect(res.result).toBe('failed');
    expect(res.cleanedUp).toBe(false);
    expect(client.deleteTestRun).not.toHaveBeenCalled();
  });

  test('cleanupPolicy=always deletes even on exit 99/107, and cleanupPolicy=never preserves even on exit 0', async () => {
    const clientAlways = makeBaseWaitClient({
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => [
        makeTerminatedRunnerPod('r1-1-aaa', 107, 'Error'),
        makeTerminatedRunnerPod('r1-2-bbb', 99, 'Error'),
      ]),
    });

    const resAlways = await waitForRun(clientAlways, dummyKc, {
      run: makeRun('r1', 'finished', 2),
      namespace: 'perf',
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'always',
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    // Priority: script error (107) > thresholds (99)
    expect(resAlways.exitCode).toBe(ExitCode.SCRIPT_ERROR);
    expect(resAlways.result).toBe('error');
    expect(resAlways.cleanedUp).toBe(true);
    expect(clientAlways.deleteTestRun).toHaveBeenCalledWith('r1', 'perf');

    const clientNever = makeBaseWaitClient({
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => [
        makeTerminatedRunnerPod('r2-1-aaa', 0, 'Completed'),
      ]),
    });

    const resNever = await waitForRun(clientNever, dummyKc, {
      run: makeRun('r2', 'finished', 1),
      namespace: 'perf',
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'never',
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    expect(resNever.exitCode).toBe(ExitCode.OK);
    expect(resNever.cleanedUp).toBe(false);
    expect(clientNever.deleteTestRun).not.toHaveBeenCalled();
  });

  test('stage=finished with exit 103 reports result=stopped and exitCode=103', async () => {
    const client = makeBaseWaitClient({
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => [
        makeTerminatedRunnerPod('r-stop-1-aaa', 103, 'Error'),
      ]),
    });

    const res = await waitForRun(client, dummyKc, {
      run: makeRun('r-stop', 'finished', 1),
      namespace: 'perf',
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'on-success',
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    expect(res.exitCode).toBe(ExitCode.STOPPED);
    expect(res.result).toBe('stopped');
    expect(res.cleanedUp).toBe(false);
  });

  test('detects early ImagePullBackOff via watch+poll loop without waiting for full timeout', async () => {
    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async () => new AbortController()),
    };

    const badPod: k8s.V1Pod = {
      metadata: { name: 'r-bad-1-aaa', labels: { runner: 'true' } },
      status: {
        phase: 'Pending',
        containerStatuses: [
          {
            name: 'k6',
            ready: false,
            restartCount: 0,
            image: 'bad/k6:404',
            imageID: '',
            state: { waiting: { reason: 'ImagePullBackOff', message: 'not found' } },
          },
        ],
      },
    };

    const client = makeBaseWaitClient({
      getTestRun: jest.fn<WaitRunClient['getTestRun']>(async () => makeRun('r-bad', 'created', 1)),
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => [badPod]),
    });

    const res = await waitForRun(client, dummyKc, {
      run: makeRun('r-bad', 'created', 1),
      namespace: 'perf',
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'on-success',
      pollIntervalMs: 25,
      watchOptions: { watchFactory: () => fakeWatch },
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    expect(res.exitCode).toBe(ExitCode.ERROR);
    expect(res.result).toBe('error');
    expect(res.failureReason).toContain('ImagePullBackOff');
    expect(res.cleanedUp).toBe(false);
  });

  test('SIGINT without --stop-on-interrupt detaches cleanly with exit 130 without deleting or stopping the run', async () => {
    const abortCtrl = new AbortController();
    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async () => {
        setTimeout(() => abortCtrl.abort(), 30);
        return new AbortController();
      }),
    };

    const client = makeBaseWaitClient({
      getTestRun: jest.fn<WaitRunClient['getTestRun']>(async () => makeRun('r-live', 'started', 2)),
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => []),
    });

    const res = await waitForRun(client, dummyKc, {
      run: makeRun('r-live', 'started', 2),
      namespace: 'perf',
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'always',
      stopOnInterrupt: false,
      pollIntervalMs: 100,
      watchOptions: { watchFactory: () => fakeWatch },
      signal: abortCtrl.signal,
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    expect(res.exitCode).toBe(ExitCode.INTERRUPTED);
    expect(res.detached).toBe(true);
    expect(res.cleanedUp).toBe(false);
    expect(mockStopRunnerGracefully).not.toHaveBeenCalled();
    expect(client.deleteTestRun).not.toHaveBeenCalled();
    expect(client.deleteJob).not.toHaveBeenCalled();
  });

  test('SIGINT with --stop-on-interrupt calls stopRun gracefully and exits with 130', async () => {
    const abortCtrl = new AbortController();
    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async () => {
        setTimeout(() => abortCtrl.abort(), 30);
        return new AbortController();
      }),
    };

    mockStopRunnerGracefully.mockResolvedValue(true);
    mockGetRunnerStatus.mockResolvedValue({
      vus: 12,
      vusMax: 50,
      running: true,
      paused: false,
      stopped: false,
      tainted: false,
    });

    const runningPod: k8s.V1Pod = {
      metadata: { name: 'r-int-1-aaa', labels: { runner: 'true' } },
      status: { phase: 'Running' },
    };

    const client = makeBaseWaitClient({
      getTestRun: jest.fn<WaitRunClient['getTestRun']>(async () => makeRun('r-int', 'started', 1)),
      listPodsForRun: jest.fn<WaitRunClient['listPodsForRun']>(async () => [runningPod]),
    });

    const res = await waitForRun(client, dummyKc, {
      run: makeRun('r-int', 'started', 1),
      namespace: 'perf',
      capabilities: { canProxyPods: true },
      config: makeDefaultConfig(),
      currentUser: 'alice',
      cleanupPolicy: 'on-success',
      stopOnInterrupt: true,
      pollIntervalMs: 100,
      watchOptions: { watchFactory: () => fakeWatch },
      signal: abortCtrl.signal,
      skipSigintHandler: true,
      outputStream: new PassThrough(),
    });

    expect(res.exitCode).toBe(ExitCode.INTERRUPTED);
    expect(res.detached).toBe(false);
    expect(mockStopRunnerGracefully).toHaveBeenCalledWith(dummyKc, 'perf', 'r-int-1-aaa', 4000);
    expect(client.patchTestRunAnnotations).toHaveBeenCalled();
  });
});
