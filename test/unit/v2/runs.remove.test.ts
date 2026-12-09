import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  LABEL_MANAGED_BY,
  LABEL_USER,
  MANAGED_BY_VALUE,
  type TestRunResource,
} from '../../../src/core/k8s/types';

const mockConfirmPrompt = jest.fn<
  (message: string, defaultVal?: boolean, yesFlag?: boolean) => Promise<boolean>
>();

jest.mock('../../../src/ui/prompts', () => {
  const actual = jest.requireActual('../../../src/ui/prompts') as Record<string, unknown>;
  return {
    ...actual,
    confirmPrompt: (...args: [string, boolean?, boolean?]) => mockConfirmPrompt(...args),
  };
});

import { removeRuns, type RemoveRunsClient } from '../../../src/core/runs/remove';

function makeRun(
  name: string,
  opts: {
    user?: string;
    stage?: string;
    createdAt?: string;
    configMapName?: string;
    pvcName?: string;
  } = {},
): TestRunResource {
  return {
    apiVersion: 'k6.io/v1alpha1',
    kind: 'TestRun',
    metadata: {
      name,
      namespace: 'perf',
      creationTimestamp: opts.createdAt ?? new Date().toISOString(),
      labels: {
        [LABEL_MANAGED_BY]: MANAGED_BY_VALUE,
        [LABEL_USER]: opts.user ?? 'alice',
      },
    },
    spec: {
      parallelism: 1,
      script: opts.pvcName
        ? { volumeClaim: { name: opts.pvcName, file: 'archive.tar' } }
        : { configMap: { name: opts.configMapName ?? `${name}-script`, file: 'archive.tar' } },
    },
    status: { stage: opts.stage ?? 'finished' },
  };
}

function createClient(overrides: Partial<RemoveRunsClient> = {}): RemoveRunsClient {
  return {
    listTestRuns: jest.fn<RemoveRunsClient['listTestRuns']>(async () => []),
    deleteTestRun: jest.fn<RemoveRunsClient['deleteTestRun']>(async () => true),
    removeOwnerReferences: jest.fn<RemoveRunsClient['removeOwnerReferences']>(async () => {}),
    listManagedResources: jest.fn<RemoveRunsClient['listManagedResources']>(async () => ({
      testRuns: [],
      configMaps: [],
      pvcs: [],
      secrets: [],
      pods: [],
    })),
    deleteConfigMap: jest.fn<RemoveRunsClient['deleteConfigMap']>(async () => true),
    deletePVC: jest.fn<RemoveRunsClient['deletePVC']>(async () => true),
    deleteSecret: jest.fn<RemoveRunsClient['deleteSecret']>(async () => true),
    deletePod: jest.fn<RemoveRunsClient['deletePod']>(async () => true),
    ...overrides,
  };
}

describe('runs removeRuns (§5.3, §7.2, §7.4)', () => {
  beforeEach(() => {
    mockConfirmPrompt.mockReset();
  });

  test('--keep-script removes ownerReferences from ConfigMap and PVC STRICTLY BEFORE deleting TestRun', async () => {
    const callOrder: string[] = [];
    const runCm = makeRun('run-cm', { configMapName: 'run-cm-script' });
    const runPvc = makeRun('run-pvc', { pvcName: 'run-pvc-script' });

    const client = createClient({
      listTestRuns: jest.fn<RemoveRunsClient['listTestRuns']>(async () => [runCm, runPvc]),
      removeOwnerReferences: jest.fn<RemoveRunsClient['removeOwnerReferences']>(
        async (kind, name) => {
          callOrder.push(`detach:${kind}:${name}`);
        },
      ),
      deleteTestRun: jest.fn<RemoveRunsClient['deleteTestRun']>(async (name) => {
        callOrder.push(`delete:${name}`);
        return true;
      }),
    });

    const res = await removeRuns(client, {
      runArgs: ['run-cm', 'run-pvc'],
      namespace: 'perf',
      currentUser: 'alice',
      keepScript: true,
      yes: true,
    });

    expect(res.mode).toBe('targets');
    expect(res.deletedRuns).toHaveLength(2);
    expect(callOrder).toEqual([
      'detach:ConfigMap:run-cm-script',
      'delete:run-cm',
      'detach:PersistentVolumeClaim:run-pvc-script',
      'delete:run-pvc',
    ]);
    expect(res.deletedRuns[0].preservedScript).toEqual({
      kind: 'ConfigMap',
      name: 'run-cm-script',
    });
    expect(res.deletedRuns[1].preservedScript).toEqual({
      kind: 'PersistentVolumeClaim',
      name: 'run-pvc-script',
    });
  });

  test('--finished deletes only finished and error TestRuns, skipping active runs', async () => {
    const runs = [
      makeRun('run-done', { stage: 'finished' }),
      makeRun('run-err', { stage: 'error' }),
      makeRun('run-active', { stage: 'started' }),
      makeRun('run-init', { stage: 'initialization' }),
    ];

    const client = createClient({
      listTestRuns: jest.fn<RemoveRunsClient['listTestRuns']>(async () => runs),
    });

    const res = await removeRuns(client, {
      namespace: 'perf',
      currentUser: 'alice',
      finished: true,
      yes: true,
    });

    expect(res.mode).toBe('filter');
    expect(res.deletedRuns.map((r) => r.name)).toEqual(['run-done', 'run-err']);
    expect(res.skipped).toEqual(['run-active', 'run-init']);
    expect(client.deleteTestRun).toHaveBeenCalledTimes(2);
  });

  test('--older-than filters runs by creationTimestamp age', async () => {
    const now = Date.now();
    const twoHoursAgo = new Date(now - 2 * 3600 * 1000).toISOString();
    const tenMinAgo = new Date(now - 600 * 1000).toISOString();

    const runs = [
      makeRun('run-old', { stage: 'finished', createdAt: twoHoursAgo }),
      makeRun('run-recent', { stage: 'finished', createdAt: tenMinAgo }),
    ];

    const client = createClient({
      listTestRuns: jest.fn<RemoveRunsClient['listTestRuns']>(async () => runs),
    });

    const res = await removeRuns(client, {
      namespace: 'perf',
      currentUser: 'alice',
      olderThanSec: 3600,
      yes: true,
    });

    expect(res.deletedRuns.map((r) => r.name)).toEqual(['run-old']);
    expect(res.skipped).toEqual(['run-recent']);
  });

  test('--all deletes all managed TestRuns and orphan resources after confirmation', async () => {
    mockConfirmPrompt.mockResolvedValueOnce(true);

    const client = createClient({
      listManagedResources: jest.fn<RemoveRunsClient['listManagedResources']>(async () => ({
        testRuns: [makeRun('run-1', { configMapName: 'run-1-script' })],
        configMaps: [
          { metadata: { name: 'run-1-script' } },
          { metadata: { name: 'orphan-cm' } },
        ],
        pvcs: [{ metadata: { name: 'orphan-pvc' } }],
        secrets: [{ metadata: { name: 'orphan-secret' } }],
        pods: [{ metadata: { name: 'archive-uploader-1234' } }],
      })),
    });

    const res = await removeRuns(client, {
      namespace: 'perf',
      currentUser: 'alice',
      all: true,
      keepScript: true,
      yes: false,
    });

    expect(mockConfirmPrompt).toHaveBeenCalledTimes(1);
    expect(res.mode).toBe('all');
    expect(res.deletedRuns.map((r) => r.name)).toEqual(['run-1']);
    // run-1-script preserved due to --keep-script; orphan-cm still deleted
    expect(client.removeOwnerReferences).toHaveBeenCalledWith('ConfigMap', 'run-1-script', 'perf');
    expect(client.deleteConfigMap).toHaveBeenCalledWith('orphan-cm', 'perf');
    expect(client.deleteConfigMap).not.toHaveBeenCalledWith('run-1-script', 'perf');
    expect(res.deletedOrphans).toEqual({
      configMaps: ['orphan-cm'],
      pvcs: ['orphan-pvc'],
      secrets: ['orphan-secret'],
      pods: ['archive-uploader-1234'],
    });
  });

  test('defaults to latest own run and confirms when deleting another user run', async () => {
    mockConfirmPrompt.mockResolvedValueOnce(true);
    const otherRun = makeRun('bob-run', { user: 'bob', stage: 'finished' });
    const client = createClient({
      listTestRuns: jest.fn<RemoveRunsClient['listTestRuns']>(async () => [otherRun]),
    });

    const res = await removeRuns(client, {
      runArgs: ['bob-run'],
      namespace: 'perf',
      currentUser: 'alice',
      yes: false,
    });

    expect(mockConfirmPrompt).toHaveBeenCalledWith(
      expect.stringContaining('bob'),
      false,
      false,
    );
    expect(res.deletedRuns.map((r) => r.name)).toEqual(['bob-run']);
  });
});
