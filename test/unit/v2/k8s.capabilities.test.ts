import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as k8s from '@kubernetes/client-node';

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
    MergePatch: 'application/merge-patch+json',
  },
  setHeaderOptions: jest.fn((key: string, value: string) => ({
    middleware: [{ pre: jest.fn(), post: jest.fn() }],
    header: { [key]: value },
  })),
}));

import { K8sClient } from '../../../src/core/k8s/client';
import {
  detectClusterCapabilities,
  evaluateRulesReview,
  verifyMetricsServerAvailable,
} from '../../../src/core/k8s/capabilities';
import { K6_CRD_NAME, K6_GROUP, K6_PLURAL } from '../../../src/core/k8s/types';
import { PhaseTimer } from '../../../src/ui/timing';

type AccessRuleFn = (attrs: k8s.V1ResourceAttributes) => boolean;

function createMockAuthApi(
  rule: AccessRuleFn,
  ssrrHandler?: (req: { body: k8s.V1SelfSubjectRulesReview }) => Promise<k8s.V1SelfSubjectRulesReview>,
): k8s.AuthorizationV1Api {
  const api: Record<string, unknown> = {
    createSelfSubjectAccessReview: jest.fn(async ({ body }: { body: k8s.V1SelfSubjectAccessReview }) => {
      const attrs = body.spec.resourceAttributes ?? {};
      return {
        status: { allowed: rule(attrs) },
      } as k8s.V1SelfSubjectAccessReview;
    }),
  };
  if (ssrrHandler) {
    api.createSelfSubjectRulesReview = jest.fn(ssrrHandler);
  }
  return api as unknown as k8s.AuthorizationV1Api;
}

function createFakeScopeKubeConfig(server: string, context: string): k8s.KubeConfig {
  return {
    getCurrentContext: () => context,
    getCurrentCluster: () => ({ name: context, server }),
    getContexts: () => [{ name: context, cluster: context, user: context }],
    getContextObject: (name: string) =>
      name === context ? { name: context, cluster: context, user: context } : null,
    setCurrentContext: () => {},
  } as unknown as k8s.KubeConfig;
}

function makeCrd(specProperties: Record<string, unknown>): k8s.V1CustomResourceDefinition {
  return {
    metadata: { name: K6_CRD_NAME },
    spec: {
      group: K6_GROUP,
      names: { kind: 'TestRun', plural: K6_PLURAL },
      scope: 'Namespaced',
      versions: [
        {
          name: 'v1alpha1',
          served: true,
          storage: true,
          schema: {
            openAPIV3Schema: {
              type: 'object',
              properties: {
                spec: {
                  type: 'object',
                  properties: specProperties as Record<string, k8s.V1JSONSchemaProps>,
                },
              },
            },
          },
        },
      ],
    },
  };
}

describe('evaluateRulesReview', () => {
  test('combines permissions additively across multiple rules', () => {
    const rules: k8s.V1ResourceRule[] = [
      { apiGroups: [K6_GROUP], resources: [K6_PLURAL], verbs: ['get', 'list'] },
      { apiGroups: [K6_GROUP], resources: [K6_PLURAL], verbs: ['create', 'delete'] },
    ];

    expect(
      evaluateRulesReview(rules, {
        group: K6_GROUP,
        resource: K6_PLURAL,
        verbs: ['create', 'get', 'list', 'delete'],
      }),
    ).toBe(true);

    expect(
      evaluateRulesReview(rules, {
        group: K6_GROUP,
        resource: K6_PLURAL,
        verbs: ['create', 'get', 'patch'],
      }),
    ).toBe(false);
  });

  test('supports wildcard apiGroups, resources, verbs, and subresource patterns', () => {
    expect(
      evaluateRulesReview(
        [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }],
        { group: 'metrics.k8s.io', resource: 'pods', verbs: ['list'] },
      ),
    ).toBe(true);

    expect(
      evaluateRulesReview(
        [{ apiGroups: [''], resources: ['pods/*'], verbs: ['get'] }],
        { group: '', resource: 'pods', subresource: 'log', verbs: ['get'] },
      ),
    ).toBe(true);

    expect(
      evaluateRulesReview(
        [{ apiGroups: [''], resources: ['*/proxy'], verbs: ['get', 'create'] }],
        { group: '', resource: 'pods', subresource: 'proxy', verbs: ['get', 'create'] },
      ),
    ).toBe(true);
  });

  test('matches exact subresources and does not treat base resource as granting subresource', () => {
    const baseOnly: k8s.V1ResourceRule[] = [
      { apiGroups: [''], resources: ['pods'], verbs: ['get', 'create', 'list', 'delete'] },
    ];
    expect(
      evaluateRulesReview(baseOnly, {
        group: '',
        resource: 'pods',
        subresource: 'log',
        verbs: ['get'],
      }),
    ).toBe(false);
    expect(
      evaluateRulesReview(baseOnly, {
        group: '',
        resource: 'pods',
        subresource: 'proxy',
        verbs: ['get', 'create'],
      }),
    ).toBe(false);

    const withSubresources: k8s.V1ResourceRule[] = [
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
      { apiGroups: [''], resources: ['pods/proxy'], verbs: ['get', 'create'] },
    ];
    expect(
      evaluateRulesReview(withSubresources, {
        group: '',
        resource: 'pods',
        subresource: 'log',
        verbs: ['get'],
      }),
    ).toBe(true);
    expect(
      evaluateRulesReview(withSubresources, {
        group: '',
        resource: 'pods',
        subresource: 'proxy',
        verbs: ['get', 'create'],
      }),
    ).toBe(true);
  });

  test('ignores rules restricted to specific resourceNames', () => {
    const rules: k8s.V1ResourceRule[] = [
      {
        apiGroups: [''],
        resources: ['secrets'],
        resourceNames: ['only-one-secret'],
        verbs: ['*'],
      },
    ];

    expect(
      evaluateRulesReview(rules, {
        group: '',
        resource: 'secrets',
        verbs: ['get'],
      }),
    ).toBe(false);
  });
});

describe('k8s capabilities detection', () => {
  test('detects CRD v1.1 schema (no spec.args, no initializer.disabled) with full permissions', async () => {
    const authApi = createMockAuthApi(() => true);
    const apiExtensionsApi = {
      readCustomResourceDefinition: jest.fn(async () =>
        makeCrd({
          parallelism: { type: 'integer' },
          arguments: { type: 'string' },
          initializer: { type: 'object', properties: { image: { type: 'string' } } },
        }),
      ),
    } as unknown as k8s.ApiextensionsV1Api;

    const metrics = {
      getPodMetrics: jest.fn(async () => ({ items: [] })),
    } as unknown as k8s.Metrics;

    const client = new K8sClient({ authApi, apiExtensionsApi, metrics });
    const caps = await detectClusterCapabilities(client, 'perf');

    expect(caps.canManageTestRuns).toBe(true);
    expect(caps.canListNodes).toBe(true);
    expect(caps.canListAllPods).toBe(true);
    expect(caps.canProxyPods).toBe(true);
    expect(caps.canReadCRD).toBe(true);
    expect(caps.crdInstalled).toBe(true);
    expect(caps.supportsSpecArgs).toBe(false);
    expect(caps.supportsDisableInitializer).toBe(false);
    expect(caps.metricsServerAvailable).toBe(true);
  });

  test('detects CRD v1.6 schema (supports spec.args and spec.initializer.disabled)', async () => {
    const authApi = createMockAuthApi(() => true);
    const apiExtensionsApi = {
      readCustomResourceDefinition: jest.fn(async () =>
        makeCrd({
          parallelism: { type: 'integer' },
          args: { type: 'array' },
          arguments: { type: 'string' },
          initializer: {
            type: 'object',
            properties: {
              disabled: { type: 'boolean' },
              image: { type: 'string' },
            },
          },
        }),
      ),
    } as unknown as k8s.ApiextensionsV1Api;

    const metrics = {
      getPodMetrics: jest.fn(async () => {
        throw Object.assign(new Error('HTTP-Code: 404'), { code: 404 });
      }),
    } as unknown as k8s.Metrics;

    const client = new K8sClient({ authApi, apiExtensionsApi, metrics });
    const caps = await detectClusterCapabilities(client, 'perf');

    expect(caps.crdInstalled).toBe(true);
    expect(caps.supportsSpecArgs).toBe(true);
    expect(caps.supportsDisableInitializer).toBe(true);
    // metrics-server absence degrades gracefully without throwing
    expect(caps.canReadPodMetrics).toBe(true);
    expect(caps.metricsServerAvailable).toBe(false);
  });

  test('handles partial RBAC permissions without throwing and probes CRD via listTestRuns when CRD read is forbidden', async () => {
    const authApi = createMockAuthApi((attrs) => {
      if (attrs.group === K6_GROUP && attrs.resource === K6_PLURAL && attrs.namespace === 'perf') {
        return true;
      }
      if (attrs.resource === 'configmaps' && attrs.namespace === 'perf') {
        return true;
      }
      if (attrs.resource === 'pods' && attrs.subresource === 'log' && attrs.namespace === 'perf') {
        return true;
      }
      if (attrs.resource === 'resourcequotas' && attrs.namespace === 'perf') {
        return true;
      }
      return false;
    });

    const listNamespacedCustomObject = jest.fn(async (_req: unknown) => ({ items: [] }));
    const customApi = { listNamespacedCustomObject } as unknown as k8s.CustomObjectsApi;
    const readCustomResourceDefinition = jest.fn(async () => {
      throw Object.assign(new Error('Forbidden'), { code: 403 });
    });
    const apiExtensionsApi = { readCustomResourceDefinition } as unknown as k8s.ApiextensionsV1Api;

    const client = new K8sClient({ authApi, customApi, apiExtensionsApi });
    const caps = await detectClusterCapabilities(client, 'perf');

    expect(caps.canManageTestRuns).toBe(true);
    expect(caps.canManageConfigMaps).toBe(true);
    expect(caps.canReadPodsLogs).toBe(true);
    expect(caps.canReadResourceQuotas).toBe(true);
    expect(caps.canListNodes).toBe(false);
    expect(caps.canListAllPods).toBe(false);
    expect(caps.canProxyPods).toBe(false);
    expect(caps.canReadCRD).toBe(false);
    expect(caps.canReadPodMetrics).toBe(false);
    expect(caps.metricsServerAvailable).toBe(false);

    // Direct CRD read received 403 Forbidden and fell back to listTestRuns(limit: 1)
    expect(readCustomResourceDefinition).toHaveBeenCalledTimes(1);
    expect(listNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: 'perf', plural: K6_PLURAL, limit: 1 }),
    );
    expect(caps.crdInstalled).toBe(true);
    // Conservative defaults when CRD schema cannot be inspected
    expect(caps.supportsSpecArgs).toBe(false);
    expect(caps.supportsDisableInitializer).toBe(false);
  });

  test('reports crdInstalled=false when CRD returns 404 or probe fails', async () => {
    const authApi = createMockAuthApi(() => true);
    const apiExtensionsApi = {
      readCustomResourceDefinition: jest.fn(async () => {
        throw Object.assign(new Error('Not Found'), { code: 404 });
      }),
    } as unknown as k8s.ApiextensionsV1Api;
    const metrics = {
      getPodMetrics: jest.fn(async () => ({ items: [] })),
    } as unknown as k8s.Metrics;

    const client = new K8sClient({ authApi, apiExtensionsApi, metrics });
    const caps = await detectClusterCapabilities(client, 'default', { probeMetricsServer: false });

    expect(caps.canReadCRD).toBe(true);
    expect(caps.crdInstalled).toBe(false);
    expect(caps.supportsSpecArgs).toBe(false);
    expect(caps.supportsDisableInitializer).toBe(false);
    expect(caps.metricsServerAvailable).toBe(false);
  });

  test('uses SelfSubjectRulesReview fast path when complete (1 SSRR + 2 cluster SSARs, no namespaced SSARs)', async () => {
    const ssarAttrs: k8s.V1ResourceAttributes[] = [];
    const authApi = createMockAuthApi(
      (attrs) => {
        ssarAttrs.push(attrs);
        return attrs.resource === 'nodes';
      },
      async () => ({
        spec: { namespace: 'perf' },
        status: {
          incomplete: false,
          nonResourceRules: [],
          resourceRules: [
            { apiGroups: [K6_GROUP], resources: [K6_PLURAL], verbs: ['*'] },
            { apiGroups: [''], resources: ['configmaps', 'secrets', 'pods'], verbs: ['create', 'get', 'list', 'patch', 'delete'] },
            { apiGroups: [''], resources: ['pods/log', 'events', 'resourcequotas', 'limitranges'], verbs: ['get', 'list'] },
            { apiGroups: [''], resources: ['pods/proxy'], verbs: ['get', 'create'] },
            { apiGroups: ['batch'], resources: ['jobs'], verbs: ['list', 'delete'] },
            { apiGroups: ['metrics.k8s.io'], resources: ['pods'], verbs: ['list'] },
          ],
        },
      }),
    );

    const apiExtensionsApi = {
      readCustomResourceDefinition: jest.fn(async () => makeCrd({ args: { type: 'array' } })),
    } as unknown as k8s.ApiextensionsV1Api;
    const metrics = {
      getPodMetrics: jest.fn(async () => ({ items: [] })),
    } as unknown as k8s.Metrics;

    const client = new K8sClient({ authApi, apiExtensionsApi, metrics });
    const timer = new PhaseTimer();
    const caps = await detectClusterCapabilities(client, 'perf', { timer });

    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(1);
    // Only the 2 cluster-scoped SSARs (nodes + pods without namespace)
    expect(authApi.createSelfSubjectAccessReview).toHaveBeenCalledTimes(2);
    expect(ssarAttrs.every((a) => a.namespace === undefined)).toBe(true);
    expect(ssarAttrs.map((a) => a.resource).sort()).toEqual(['nodes', 'pods']);

    expect(caps.canManageTestRuns).toBe(true);
    expect(caps.canManageConfigMaps).toBe(true);
    expect(caps.canManagePVCs).toBe(false);
    expect(caps.canListNodes).toBe(true);
    expect(caps.canListAllPods).toBe(false);
    expect(caps.canProxyPods).toBe(true);
    expect(caps.canReadPodMetrics).toBe(true);
    expect(caps.crdInstalled).toBe(true);
    expect(caps.supportsSpecArgs).toBe(true);
    expect(caps.metricsServerAvailable).toBe(true);

    const labels = timer.getEntries().map((e) => e.label);
    expect(labels).toContain('k8s.capabilities.ssrr');
    expect(labels).toContain('k8s.capabilities.crd');
    expect(labels[labels.length - 1]).toBe('k8s.capabilities.metricsProbe');
    expect(labels.some((l) => l.startsWith('k8s.capabilities.ssar('))).toBe(false);
  });

  test('falls back to SSAR only for denied capabilities when SelfSubjectRulesReview is incomplete', async () => {
    const ssarAttrs: k8s.V1ResourceAttributes[] = [];
    const authApi = createMockAuthApi(
      (attrs) => {
        ssarAttrs.push(attrs);
        if (attrs.namespace === 'perf' && attrs.resource === 'events') return true;
        if (attrs.namespace === 'perf' && attrs.resource === 'jobs') return true;
        return false;
      },
      async () => ({
        spec: { namespace: 'perf' },
        status: {
          incomplete: true,
          nonResourceRules: [],
          resourceRules: [
            // Already allowed via additive SSRR rules — must NOT be re-checked via SSAR
            { apiGroups: [K6_GROUP], resources: [K6_PLURAL], verbs: ['*'] },
            {
              apiGroups: [''],
              resources: ['configmaps', 'secrets', 'persistentvolumeclaims', 'pods'],
              verbs: ['*'],
            },
            {
              apiGroups: [''],
              resources: ['pods/log', 'pods/proxy', 'resourcequotas', 'limitranges'],
              verbs: ['*'],
            },
            { apiGroups: ['metrics.k8s.io'], resources: ['pods'], verbs: ['list'] },
          ],
        },
      }),
    );

    const apiExtensionsApi = {
      readCustomResourceDefinition: jest.fn(async () => makeCrd({})),
    } as unknown as k8s.ApiextensionsV1Api;
    const metrics = {
      getPodMetrics: jest.fn(async () => ({ items: [] })),
    } as unknown as k8s.Metrics;

    const client = new K8sClient({ authApi, apiExtensionsApi, metrics });
    const timer = new PhaseTimer();
    const caps = await detectClusterCapabilities(client, 'perf', { probeMetricsServer: false, timer });

    // Remaining false capabilities from SSRR: canDeleteJobs (2 verbs) + canReadEvents (1 verb) = 3 SSARs
    // Plus the 2 cluster-scoped SSARs = 5 total SSAR calls
    expect(authApi.createSelfSubjectAccessReview).toHaveBeenCalledTimes(5);
    const namespacedSsars = ssarAttrs.filter((a) => a.namespace === 'perf');
    expect(namespacedSsars.map((a) => `${a.resource}:${a.verb}`).sort()).toEqual([
      'events:list',
      'jobs:delete',
      'jobs:list',
    ]);

    expect(caps.canManageTestRuns).toBe(true);
    expect(caps.canDeleteJobs).toBe(true);
    expect(caps.canReadEvents).toBe(true);
    expect(timer.getEntries().map((e) => e.label)).toContain('k8s.capabilities.ssar(3)');
  });

  test('falls back to full namespaced SSAR when SelfSubjectRulesReview throws', async () => {
    const authApi = createMockAuthApi(
      () => true,
      async () => {
        throw Object.assign(new Error('Forbidden'), { code: 403 });
      },
    );
    const apiExtensionsApi = {
      readCustomResourceDefinition: jest.fn(async () => makeCrd({})),
    } as unknown as k8s.ApiextensionsV1Api;

    const client = new K8sClient({ authApi, apiExtensionsApi });
    const timer = new PhaseTimer();
    const caps = await detectClusterCapabilities(client, 'perf', { probeMetricsServer: false, timer });

    expect(caps.canManageTestRuns).toBe(true);
    expect(caps.canListNodes).toBe(true);
    // 2 cluster SSARs + 32 namespaced SSAR fallback checks
    expect(authApi.createSelfSubjectAccessReview).toHaveBeenCalledTimes(34);
    expect(timer.getEntries().map((e) => e.label)).toContain('k8s.capabilities.ssar(32)');
  });

  test('verifyMetricsServerAvailable short-circuits when RBAC denies metrics', async () => {
    const getPodMetrics = jest.fn(async (_ns?: string) => ({ items: [] }));
    const client = new K8sClient({ metrics: { getPodMetrics } as unknown as k8s.Metrics });

    expect(await verifyMetricsServerAvailable(client, 'perf', false)).toBe(false);
    expect(getPodMetrics).not.toHaveBeenCalled();

    expect(await verifyMetricsServerAvailable(client, 'perf', true)).toBe(true);
    expect(getPodMetrics).toHaveBeenCalledWith('perf');
  });

  test('records SSAR, CRD, and metricsProbe phases when a PhaseTimer is provided (without SSRR)', async () => {
    const authApi = createMockAuthApi(() => true);
    const apiExtensionsApi = {
      readCustomResourceDefinition: jest.fn(async () => makeCrd({ args: { type: 'array' } })),
    } as unknown as k8s.ApiextensionsV1Api;
    const metrics = {
      getPodMetrics: jest.fn(async () => ({ items: [] })),
    } as unknown as k8s.Metrics;

    const client = new K8sClient({ authApi, apiExtensionsApi, metrics });
    const timer = new PhaseTimer();
    await detectClusterCapabilities(client, 'perf', { probeMetricsServer: true, timer });

    const labels = timer.getEntries().map((e) => e.label);
    expect(labels).toHaveLength(3);
    expect(labels.slice(0, 2).sort()).toEqual(['k8s.capabilities.crd', 'k8s.capabilities.ssar(34)']);
    expect(labels[2]).toBe('k8s.capabilities.metricsProbe');
  });
});

describe('k8s capabilities disk cache', () => {
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-cap-cache-'));
  });

  afterEach(async () => {
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  function createScopedClient(opts?: {
    allowAll?: boolean;
    crdFails?: boolean;
    metricsAvailable?: boolean;
  }) {
    const allowAll = opts?.allowAll ?? true;
    const authApi = createMockAuthApi(
      () => allowAll,
      async () => ({
        spec: { namespace: 'perf' },
        status: {
          incomplete: false,
          nonResourceRules: [],
          resourceRules: allowAll ? [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }] : [],
        },
      }),
    );
    const readCustomResourceDefinition = jest.fn(async () => {
      if (opts?.crdFails) {
        throw Object.assign(new Error('ECONNREFUSED'), { code: 503 });
      }
      return makeCrd({ args: { type: 'array' } });
    });
    const apiExtensionsApi = { readCustomResourceDefinition } as unknown as k8s.ApiextensionsV1Api;
    const listNamespacedCustomObject = jest.fn(async () => {
      throw new Error('cluster unreachable');
    });
    const customApi = { listNamespacedCustomObject } as unknown as k8s.CustomObjectsApi;
    const getPodMetrics = jest.fn(async () => {
      if (opts?.metricsAvailable === false) {
        throw Object.assign(new Error('Not Found'), { code: 404 });
      }
      return { items: [] };
    });
    const metrics = { getPodMetrics } as unknown as k8s.Metrics;
    const kubeConfig = createFakeScopeKubeConfig('https://cluster.example.com:6443', 'prod-ctx');
    const client = new K8sClient({ kubeConfig, authApi, apiExtensionsApi, customApi, metrics });

    return { client, authApi, readCustomResourceDefinition, getPodMetrics };
  }

  test('returns cached capabilities on second call with 0 API calls', async () => {
    const { client, authApi, readCustomResourceDefinition, getPodMetrics } = createScopedClient();

    const first = await detectClusterCapabilities(client, 'perf', { cacheDir });
    expect(first.canManageTestRuns).toBe(true);
    expect(first.metricsServerAvailable).toBe(true);
    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(1);
    expect(readCustomResourceDefinition).toHaveBeenCalledTimes(1);
    expect(getPodMetrics).toHaveBeenCalledTimes(1);

    const timer = new PhaseTimer();
    const second = await detectClusterCapabilities(client, 'perf', { cacheDir, timer });
    expect(second).toEqual(first);
    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(1);
    expect(authApi.createSelfSubjectAccessReview).toHaveBeenCalledTimes(2);
    expect(readCustomResourceDefinition).toHaveBeenCalledTimes(1);
    expect(getPodMetrics).toHaveBeenCalledTimes(1);
    expect(timer.getEntries().map((e) => e.label)).toEqual(['k8s.capabilities.cacheHit']);
  });

  test('re-probes when cache TTL expires and when bypassCache is true', async () => {
    const { client, authApi, readCustomResourceDefinition } = createScopedClient();

    await detectClusterCapabilities(client, 'perf', { cacheDir, cacheTtlMs: 60_000 });
    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(1);

    // bypassCache=true skips reading cache and probes live
    await detectClusterCapabilities(client, 'perf', {
      cacheDir,
      cacheTtlMs: 60_000,
      bypassCache: true,
    });
    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(2);
    expect(readCustomResourceDefinition).toHaveBeenCalledTimes(2);

    // Expired TTL (cacheTtlMs: 0) misses cache and probes live
    await detectClusterCapabilities(client, 'perf', { cacheDir, cacheTtlMs: 0 });
    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(3);
  });

  test('does not cache all-false results from a transient cluster disconnect', async () => {
    const { client, authApi } = createScopedClient({ allowAll: false, crdFails: true });

    const first = await detectClusterCapabilities(client, 'perf', { cacheDir });
    expect(first.canManageTestRuns).toBe(false);
    expect(first.crdInstalled).toBe(false);

    const files = await fs.readdir(cacheDir);
    expect(files).toHaveLength(0);

    // Second call probes live again
    await detectClusterCapabilities(client, 'perf', { cacheDir });
    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(2);
  });

  test('upgrades cached entry when probeMetricsServer=true hits an entry cached with probedMetricsServer=false', async () => {
    const { client, authApi, readCustomResourceDefinition, getPodMetrics } = createScopedClient({
      metricsAvailable: true,
    });

    // 1st call: probeMetricsServer=false -> caches RBAC/CRD without probing metrics-server
    const first = await detectClusterCapabilities(client, 'perf', {
      cacheDir,
      probeMetricsServer: false,
    });
    expect(first.canReadPodMetrics).toBe(true);
    expect(first.metricsServerAvailable).toBe(false);
    expect(getPodMetrics).not.toHaveBeenCalled();

    // 2nd call: probeMetricsServer=true -> runs ONLY metrics-server probe and upgrades cache
    const upgradeTimer = new PhaseTimer();
    const second = await detectClusterCapabilities(client, 'perf', {
      cacheDir,
      probeMetricsServer: true,
      timer: upgradeTimer,
    });
    expect(second.metricsServerAvailable).toBe(true);
    expect(authApi.createSelfSubjectRulesReview).toHaveBeenCalledTimes(1);
    expect(readCustomResourceDefinition).toHaveBeenCalledTimes(1);
    expect(getPodMetrics).toHaveBeenCalledTimes(1);
    expect(upgradeTimer.getEntries().map((e) => e.label)).toEqual(['k8s.capabilities.metricsProbe']);

    // 3rd call: pure cache hit with upgraded metricsServerAvailable=true
    const hitTimer = new PhaseTimer();
    const third = await detectClusterCapabilities(client, 'perf', {
      cacheDir,
      probeMetricsServer: true,
      timer: hitTimer,
    });
    expect(third.metricsServerAvailable).toBe(true);
    expect(getPodMetrics).toHaveBeenCalledTimes(1);
    expect(hitTimer.getEntries().map((e) => e.label)).toEqual(['k8s.capabilities.cacheHit']);
  });
});
