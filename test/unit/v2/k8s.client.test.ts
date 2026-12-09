import http from 'node:http';
import type https from 'node:https';
import type { AddressInfo } from 'node:net';
import { describe, expect, jest, test } from '@jest/globals';
import type * as k8s from '@kubernetes/client-node';

const mockSetHeaderOptions = jest.fn((key: string, value: string) => ({
  middleware: [{ pre: jest.fn(), post: jest.fn() }],
  __header: { key, value },
}));

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn(),
  CoreV1Api: jest.fn(),
  BatchV1Api: jest.fn(),
  CustomObjectsApi: jest.fn(),
  AuthorizationV1Api: jest.fn(),
  ApiextensionsV1Api: jest.fn(),
  Metrics: jest.fn(),
  Log: jest.fn(),
  Exec: jest.fn(),
  Watch: jest.fn(),
  PatchStrategy: {
    JsonPatch: 'application/json-patch+json',
    MergePatch: 'application/merge-patch+json',
    StrategicMergePatch: 'application/strategic-merge-patch+json',
    ServerSideApply: 'application/apply-patch+yaml',
  },
  setHeaderOptions: (key: string, value: string) => mockSetHeaderOptions(key, value),
}));

import { ClusterError } from '../../../src/core/errors';
import { K8sClient } from '../../../src/core/k8s/client';
import { getRunnerStatus, stopRunnerGracefully } from '../../../src/core/k8s/proxy';
import {
  K6_GROUP,
  K6_PLURAL,
  K6_VERSION,
  LABEL_MANAGED_BY,
  LABEL_ROLE,
  MANAGED_BY_VALUE,
} from '../../../src/core/k8s/types';

function createFakeKubeConfig(opts: {
  contexts: Array<{ name: string; server: string; token?: string }>;
  currentContext: string;
}): k8s.KubeConfig {
  let current = opts.currentContext;
  const byName = new Map(opts.contexts.map((c) => [c.name, c]));

  return {
    getContexts: () => opts.contexts.map((c) => ({ name: c.name, cluster: c.name, user: c.name })),
    getContextObject: (name: string) => {
      const found = byName.get(name);
      return found ? { name: found.name, cluster: found.name, user: found.name } : null;
    },
    getCurrentContext: () => current,
    setCurrentContext: (name: string) => {
      current = name;
    },
    getCurrentCluster: () => {
      const found = byName.get(current);
      return found ? { name: found.name, server: found.server, skipTLSVerify: true } : null;
    },
    applyToHTTPSOptions: async (reqOpts: https.RequestOptions) => {
      const found = byName.get(current);
      if (found?.token) {
        reqOpts.headers = {
          ...(reqOpts.headers ?? {}),
          Authorization: `Bearer ${found.token}`,
        };
      }
    },
  } as unknown as k8s.KubeConfig;
}

describe('K8sClient core operations', () => {
  test('validates explicit --context and throws ClusterError when missing', () => {
    const kc = createFakeKubeConfig({
      contexts: [{ name: 'prod', server: 'https://prod.example.com' }],
      currentContext: 'prod',
    });

    const validClient = new K8sClient({ kubeConfig: kc, context: 'prod' });
    expect(validClient.getCurrentContext()).toBe('prod');
    expect(validClient.getClusterServer()).toBe('https://prod.example.com');

    expect(() => new K8sClient({ kubeConfig: kc, context: 'nonexistent' })).toThrow(ClusterError);
  });

  test('handles 404 -> null on getTestRun and uses cluster-wide listTestRuns when namespace is undefined', async () => {
    const customApi = {
      getNamespacedCustomObject: jest.fn(async () => {
        throw Object.assign(new Error('HTTP-Code: 404'), { code: 404 });
      }),
      listClusterCustomObject: jest.fn(async () => ({
        items: [
          {
            apiVersion: 'k6.io/v1alpha1',
            kind: 'TestRun',
            metadata: { name: 'r1' },
            spec: { parallelism: 1, script: {} },
          },
        ],
      })),
      listNamespacedCustomObject: jest.fn(async () => ({ items: [] })),
      patchNamespacedCustomObject: jest.fn(async () => ({ metadata: { name: 'r1' } })),
    } as unknown as k8s.CustomObjectsApi;

    const client = new K8sClient({ customApi });

    expect(await client.getTestRun('missing', 'perf')).toBeNull();

    const allNs = await client.listTestRuns(undefined, `${LABEL_MANAGED_BY}=${MANAGED_BY_VALUE}`);
    expect(allNs).toHaveLength(1);
    expect(customApi.listClusterCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({
        group: K6_GROUP,
        version: K6_VERSION,
        plural: K6_PLURAL,
        labelSelector: `${LABEL_MANAGED_BY}=${MANAGED_BY_VALUE}`,
      }),
    );

    await client.patchTestRunAnnotations('r1', 'perf', { 'k6ctl.io/stopped-by': 'alice' });
    expect(mockSetHeaderOptions).toHaveBeenCalledWith('Content-Type', 'application/merge-patch+json');
    expect(customApi.patchNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'r1',
        namespace: 'perf',
        body: { metadata: { annotations: { 'k6ctl.io/stopped-by': 'alice' } } },
      }),
      expect.objectContaining({
        middleware: expect.any(Array),
      }),
    );
  });

  test('patchOwnerReference and removeOwnerReferences send MergePatch Content-Type', async () => {
    mockSetHeaderOptions.mockClear();
    const coreApi = {
      patchNamespacedConfigMap: jest.fn(async () => ({})),
      patchNamespacedPersistentVolumeClaim: jest.fn(async () => ({})),
      patchNamespacedSecret: jest.fn(async () => ({})),
    } as unknown as k8s.CoreV1Api;

    const client = new K8sClient({ coreApi });
    await client.patchOwnerReference('ConfigMap', 'run-script', 'perf', {
      apiVersion: 'k6.io/v1alpha1',
      kind: 'TestRun',
      name: 'run',
      uid: 'uid-123',
    });

    expect(mockSetHeaderOptions).toHaveBeenCalledWith('Content-Type', 'application/merge-patch+json');
    expect(coreApi.patchNamespacedConfigMap).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'run-script',
        namespace: 'perf',
        body: {
          metadata: {
            ownerReferences: [
              expect.objectContaining({ name: 'run', uid: 'uid-123', controller: true }),
            ],
          },
        },
      }),
      expect.objectContaining({ middleware: expect.any(Array) }),
    );

    await client.removeOwnerReferences('PersistentVolumeClaim', 'run-pvc', 'perf');
    expect(coreApi.patchNamespacedPersistentVolumeClaim).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'run-pvc',
        namespace: 'perf',
        body: { metadata: { ownerReferences: null } },
      }),
      expect.objectContaining({ middleware: expect.any(Array) }),
    );
  });

  test('createPVCWithArchive inherits runner pod specs, streams archive, and cleans up uploader pod', async () => {
    let createdPodBody: k8s.V1Pod | undefined;
    const coreApi = {
      createNamespacedPersistentVolumeClaim: jest.fn(
        async ({ body }: { body: k8s.V1PersistentVolumeClaim }) => body,
      ),
      createNamespacedPod: jest.fn(async ({ body }: { body: k8s.V1Pod }) => {
        createdPodBody = body;
        return body;
      }),
      readNamespacedPod: jest.fn(async () => ({ status: { phase: 'Running' } })),
      deleteNamespacedPod: jest.fn(async () => ({})),
      deleteNamespacedPersistentVolumeClaim: jest.fn(async () => ({})),
    } as unknown as k8s.CoreV1Api;

    const exec = {
      exec: jest.fn(
        async (
          _ns: string,
          _pod: string,
          _container: string,
          _cmd: string | string[],
          _out: unknown,
          _err: unknown,
          _in: unknown,
          _tty: boolean,
          cb?: (status: k8s.V1Status) => void,
        ) => {
          cb?.({ status: 'Success' });
          return {} as unknown;
        },
      ),
    } as unknown as k8s.Exec;

    const client = new K8sClient({ coreApi, exec });
    const pvc = await client.createPVCWithArchive({
      name: 'big-script-pvc',
      namespace: 'perf',
      filename: 'archive.tar',
      archiveBuffer: Buffer.from('tar-content'),
      storageClass: 'fast-rwx',
      accessMode: 'ReadWriteMany',
      uploaderImage: 'busybox:1.36',
      labels: { 'k6ctl.io/run': 'big-run' },
      runnerPodSpec: {
        nodeSelector: { pool: 'loadgen' },
        tolerations: [{ key: 'perf', operator: 'Exists', effect: 'NoSchedule' }],
        imagePullSecrets: ['regcred'],
        securityContext: { runAsNonRoot: true },
      },
      pollIntervalMs: 1,
    });

    expect(pvc.spec?.storageClassName).toBe('fast-rwx');
    expect(pvc.spec?.accessModes).toEqual(['ReadWriteMany']);
    expect(createdPodBody?.metadata?.name).toMatch(/^archive-uploader-/);
    expect(createdPodBody?.metadata?.labels?.[LABEL_ROLE]).toBe('uploader');
    expect(createdPodBody?.spec?.nodeSelector).toEqual({ pool: 'loadgen' });
    expect(createdPodBody?.spec?.imagePullSecrets).toEqual([{ name: 'regcred' }]);
    expect(createdPodBody?.spec?.securityContext).toEqual({ runAsNonRoot: true });
    // Uploader pod deleted in finally, PVC retained on success
    expect(coreApi.deleteNamespacedPod).toHaveBeenCalledTimes(1);
    expect(coreApi.deleteNamespacedPersistentVolumeClaim).not.toHaveBeenCalled();
  });

  test('createPVCWithArchive fails fast on ImagePullBackOff and cleans up BOTH uploader pod and orphan PVC (fix B6)', async () => {
    const coreApi = {
      createNamespacedPersistentVolumeClaim: jest.fn(
        async ({ body }: { body: k8s.V1PersistentVolumeClaim }) => body,
      ),
      createNamespacedPod: jest.fn(async ({ body }: { body: k8s.V1Pod }) => body),
      readNamespacedPod: jest.fn(async () => ({
        status: {
          phase: 'Pending',
          containerStatuses: [
            {
              name: 'uploader',
              state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image' } },
            },
          ],
        },
      })),
      deleteNamespacedPod: jest.fn(async () => ({})),
      deleteNamespacedPersistentVolumeClaim: jest.fn(async () => ({})),
    } as unknown as k8s.CoreV1Api;

    const client = new K8sClient({ coreApi });
    await expect(
      client.createPVCWithArchive({
        name: 'orphan-pvc',
        namespace: 'perf',
        filename: 'archive.tar',
        archiveBuffer: Buffer.from('data'),
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow(ClusterError);

    expect(coreApi.deleteNamespacedPod).toHaveBeenCalledTimes(1);
    expect(coreApi.deleteNamespacedPersistentVolumeClaim).toHaveBeenCalledWith({
      name: 'orphan-pvc',
      namespace: 'perf',
    });
  });

  test('getPodMetrics converts CPU to millicores and memory to bytes using units.ts', async () => {
    const metrics = {
      getPodMetrics: jest.fn(async () => ({
        items: [
          {
            metadata: { name: 'run-1-abc', namespace: 'perf' },
            timestamp: '2026-12-09T10:00:00Z',
            window: '30s',
            containers: [
              { name: 'k6', usage: { cpu: '250m', memory: '128Mi' } },
              { name: 'sidecar', usage: { cpu: '50000000n', memory: '64Mi' } },
            ],
          },
          {
            metadata: { name: 'other-pod', namespace: 'perf' },
            timestamp: '2026-12-09T10:00:00Z',
            containers: [{ name: 'app', usage: { cpu: '1', memory: '1Gi' } }],
          },
        ],
      })),
    } as unknown as k8s.Metrics;

    const client = new K8sClient({ metrics });
    const samples = await client.getPodMetrics('perf', new Set(['run-1-abc']));

    expect(samples).toHaveLength(1);
    expect(samples[0].podName).toBe('run-1-abc');
    expect(samples[0].cpuMillis).toBe(300); // 250m + 50m (50_000_000n)
    expect(samples[0].memoryBytes).toBe((128 + 64) * 1024 * 1024);
  });
});

describe('k8s pods/proxy client (getRunnerStatus & stopRunnerGracefully)', () => {
  test('communicates directly with K8s API pods/proxy path on port 6565', async () => {
    const receivedRequests: Array<{ method?: string; url?: string; body: string; auth?: string }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        receivedRequests.push({
          method: req.method,
          url: req.url,
          body,
          auth: req.headers.authorization,
        });

        if (
          req.method === 'GET' &&
          req.url === '/api/v1/namespaces/perf/pods/run-1-abc:6565/proxy/v1/status'
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                type: 'status',
                id: 'default',
                attributes: {
                  vus: 42,
                  'vus-max': 200,
                  running: true,
                  paused: false,
                  stopped: false,
                  tainted: false,
                },
              },
            }),
          );
          return;
        }

        if (
          req.method === 'PATCH' &&
          req.url === '/api/v1/namespaces/perf/pods/run-1-abc:6565/proxy/v1/status'
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: { type: 'status', id: 'default', attributes: { stopped: true } },
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const kc = createFakeKubeConfig({
        contexts: [{ name: 'local-ctx', server: `http://127.0.0.1:${port}`, token: 'secret-jwt' }],
        currentContext: 'local-ctx',
      });

      const status = await getRunnerStatus(kc, 'perf', 'run-1-abc', 2000);
      expect(status).toEqual({
        vus: 42,
        vusMax: 200,
        running: true,
        paused: false,
        stopped: false,
        tainted: false,
      });

      const stopped = await stopRunnerGracefully(kc, 'perf', 'run-1-abc', 2000);
      expect(stopped).toBe(true);

      // 404 returns null / false cleanly
      expect(await getRunnerStatus(kc, 'perf', 'missing-pod', 2000)).toBeNull();
      expect(await stopRunnerGracefully(kc, 'perf', 'missing-pod', 2000)).toBe(false);

      expect(receivedRequests[0].auth).toBe('Bearer secret-jwt');
      expect(JSON.parse(receivedRequests[1].body)).toEqual({
        data: {
          type: 'status',
          id: 'default',
          attributes: { stopped: true },
        },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
