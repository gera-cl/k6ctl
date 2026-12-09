import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as k8s from '@kubernetes/client-node';

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn(),
  Watch: jest.fn(),
}));

import { ANNOTATION_STOPPED_BY, type TestRunResource } from '../../../src/core/k8s/types';
import { configureLogger } from '../../../src/ui/logger';

const mockStopRunnerGracefully = jest.fn<
  (kc: k8s.KubeConfig, namespace: string, podName: string, timeoutMs?: number) => Promise<boolean>
>();

jest.mock('../../../src/core/k8s/proxy', () => ({
  stopRunnerGracefully: (
    kc: k8s.KubeConfig,
    namespace: string,
    podName: string,
    timeoutMs?: number,
  ) => mockStopRunnerGracefully(kc, namespace, podName, timeoutMs),
}));

import { stopRun, type StopRunClient } from '../../../src/core/runs/stop';

function makeRun(name = 'checkout-a1b2'): TestRunResource {
  return {
    apiVersion: 'k6.io/v1alpha1',
    kind: 'TestRun',
    metadata: { name, namespace: 'perf' },
    spec: {
      parallelism: 2,
      script: { configMap: { name: `${name}-script`, file: 'archive.tar' } },
    },
    status: { stage: 'started' },
  };
}

function makePod(name: string, phase: string, labels: Record<string, string> = {}): k8s.V1Pod {
  return {
    metadata: { name, namespace: 'perf', labels },
    status: { phase },
  };
}

function makeJob(name: string, labels: Record<string, string> = {}): k8s.V1Job {
  return {
    metadata: { name, namespace: 'perf', labels },
  };
}

describe('runs stopRun (§8.4)', () => {
  const dummyKc = {} as k8s.KubeConfig;
  let logChunks: Buffer[];

  beforeEach(() => {
    mockStopRunnerGracefully.mockReset();
    logChunks = [];
    const stream = new PassThrough();
    stream.on('data', (c: Buffer) => logChunks.push(c));
    configureLogger({ stream, level: 'warn', noColor: true });
  });

  test('stops running runners gracefully via pods/proxy and annotates k6ctl.io/stopped-by', async () => {
    const client: StopRunClient = {
      patchTestRunAnnotations: jest.fn<StopRunClient['patchTestRunAnnotations']>(async () =>
        makeRun(),
      ),
      listPodsForRun: jest.fn<StopRunClient['listPodsForRun']>(async () => [
        makePod('checkout-a1b2-initializer-xyz', 'Succeeded'),
        makePod('checkout-a1b2-1-aaa', 'Running', { runner: 'true' }),
        makePod('checkout-a1b2-2-bbb', 'Running', { runner: 'true' }),
      ]),
      listJobsForRun: jest.fn<StopRunClient['listJobsForRun']>(async () => []),
      deleteJob: jest.fn<StopRunClient['deleteJob']>(async () => true),
    };

    mockStopRunnerGracefully.mockResolvedValue(true);

    const res = await stopRun(client, dummyKc, {
      run: makeRun(),
      namespace: 'perf',
      currentUser: 'alice',
      capabilities: { canProxyPods: true },
    });

    expect(client.patchTestRunAnnotations).toHaveBeenCalledWith('checkout-a1b2', 'perf', {
      [ANNOTATION_STOPPED_BY]: 'alice',
    });
    expect(mockStopRunnerGracefully).toHaveBeenCalledTimes(2);
    expect(client.deleteJob).not.toHaveBeenCalled();
    expect(res).toEqual({
      runName: 'checkout-a1b2',
      namespace: 'perf',
      mode: 'graceful',
      stoppedRunners: ['checkout-a1b2-1-aaa', 'checkout-a1b2-2-bbb'],
      deletedJobs: [],
      fallbackUsed: false,
      stoppedBy: 'alice',
    });
  });

  test('--force deletes only runner Jobs with Background propagation and skips pods/proxy', async () => {
    const client: StopRunClient = {
      patchTestRunAnnotations: jest.fn<StopRunClient['patchTestRunAnnotations']>(async () =>
        makeRun(),
      ),
      listPodsForRun: jest.fn<StopRunClient['listPodsForRun']>(async () => []),
      listJobsForRun: jest.fn<StopRunClient['listJobsForRun']>(async () => [
        makeJob('checkout-a1b2-initializer'),
        makeJob('checkout-a1b2-starter'),
        makeJob('checkout-a1b2-1', { runner: 'true' }),
        makeJob('checkout-a1b2-2', { runner: 'true' }),
      ]),
      deleteJob: jest.fn<StopRunClient['deleteJob']>(async () => true),
    };

    const res = await stopRun(client, dummyKc, {
      run: makeRun(),
      namespace: 'perf',
      currentUser: 'bob',
      force: true,
    });

    expect(mockStopRunnerGracefully).not.toHaveBeenCalled();
    expect(client.patchTestRunAnnotations).toHaveBeenCalledWith('checkout-a1b2', 'perf', {
      [ANNOTATION_STOPPED_BY]: 'bob',
    });
    expect(client.deleteJob).toHaveBeenCalledTimes(2);
    expect(client.deleteJob).toHaveBeenCalledWith('checkout-a1b2-1', 'perf', 'Background');
    expect(client.deleteJob).toHaveBeenCalledWith('checkout-a1b2-2', 'perf', 'Background');
    expect(res).toEqual({
      runName: 'checkout-a1b2',
      namespace: 'perf',
      mode: 'force',
      stoppedRunners: [],
      deletedJobs: ['checkout-a1b2-1', 'checkout-a1b2-2'],
      fallbackUsed: false,
      stoppedBy: 'bob',
    });
  });

  test('falls back automatically to forced Job deletion when pods/proxy fails or returns false', async () => {
    const client: StopRunClient = {
      patchTestRunAnnotations: jest.fn<StopRunClient['patchTestRunAnnotations']>(async () =>
        makeRun(),
      ),
      listPodsForRun: jest.fn<StopRunClient['listPodsForRun']>(async () => [
        makePod('checkout-a1b2-1-aaa', 'Running', { runner: 'true' }),
      ]),
      listJobsForRun: jest.fn<StopRunClient['listJobsForRun']>(async () => [
        makeJob('checkout-a1b2-1', { runner: 'true' }),
      ]),
      deleteJob: jest.fn<StopRunClient['deleteJob']>(async () => true),
    };

    mockStopRunnerGracefully.mockResolvedValue(false);

    const res = await stopRun(client, dummyKc, {
      run: makeRun(),
      namespace: 'perf',
      currentUser: 'alice',
      capabilities: { canProxyPods: true },
    });

    expect(mockStopRunnerGracefully).toHaveBeenCalledTimes(1);
    expect(client.deleteJob).toHaveBeenCalledWith('checkout-a1b2-1', 'perf', 'Background');
    expect(res.mode).toBe('force');
    expect(res.fallbackUsed).toBe(true);
    expect(res.deletedJobs).toEqual(['checkout-a1b2-1']);
    expect(Buffer.concat(logChunks).toString('utf8')).toMatch(/falling back to forced Job deletion/i);
  });

  test('falls back immediately to forced Job deletion when capabilities.canProxyPods is false', async () => {
    const client: StopRunClient = {
      patchTestRunAnnotations: jest.fn<StopRunClient['patchTestRunAnnotations']>(async () =>
        makeRun(),
      ),
      listPodsForRun: jest.fn<StopRunClient['listPodsForRun']>(async () => []),
      listJobsForRun: jest.fn<StopRunClient['listJobsForRun']>(async () => [
        makeJob('checkout-a1b2-1'),
      ]),
      deleteJob: jest.fn<StopRunClient['deleteJob']>(async () => true),
    };

    const res = await stopRun(client, dummyKc, {
      run: makeRun(),
      namespace: 'perf',
      currentUser: 'alice',
      capabilities: { canProxyPods: false },
    });

    expect(mockStopRunnerGracefully).not.toHaveBeenCalled();
    expect(client.deleteJob).toHaveBeenCalledWith('checkout-a1b2-1', 'perf', 'Background');
    expect(res.mode).toBe('force');
    expect(res.fallbackUsed).toBe(true);
  });
});
