import { describe, expect, jest, test } from '@jest/globals';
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
  verifyMetricsServerAvailable,
} from '../../../src/core/k8s/capabilities';
import { K6_CRD_NAME, K6_GROUP, K6_PLURAL } from '../../../src/core/k8s/types';

type AccessRuleFn = (attrs: k8s.V1ResourceAttributes) => boolean;

function createMockAuthApi(rule: AccessRuleFn): k8s.AuthorizationV1Api {
  return {
    createSelfSubjectAccessReview: jest.fn(async ({ body }: { body: k8s.V1SelfSubjectAccessReview }) => {
      const attrs = body.spec.resourceAttributes ?? {};
      return {
        status: { allowed: rule(attrs) },
      } as k8s.V1SelfSubjectAccessReview;
    }),
  } as unknown as k8s.AuthorizationV1Api;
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
    const readCustomResourceDefinition = jest.fn();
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

    // Did not call readCustomResourceDefinition; fell back to listTestRuns(limit: 1)
    expect(readCustomResourceDefinition).not.toHaveBeenCalled();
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

    expect(caps.crdInstalled).toBe(false);
    expect(caps.supportsSpecArgs).toBe(false);
    expect(caps.supportsDisableInitializer).toBe(false);
    expect(caps.metricsServerAvailable).toBe(false);
  });

  test('verifyMetricsServerAvailable short-circuits when RBAC denies metrics', async () => {
    const getPodMetrics = jest.fn(async (_ns?: string) => ({ items: [] }));
    const client = new K8sClient({ metrics: { getPodMetrics } as unknown as k8s.Metrics });

    expect(await verifyMetricsServerAvailable(client, 'perf', false)).toBe(false);
    expect(getPodMetrics).not.toHaveBeenCalled();

    expect(await verifyMetricsServerAvailable(client, 'perf', true)).toBe(true);
    expect(getPodMetrics).toHaveBeenCalledWith('perf');
  });
});
