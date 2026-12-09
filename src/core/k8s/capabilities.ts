import type * as k8s from '@kubernetes/client-node';
import { logger } from '../../ui/logger';
import { isNotFoundError, type K8sClient } from './client';
import {
  K6_CRD_NAME,
  K6_GROUP,
  K6_PLURAL,
  K6_VERSION,
  type ClusterCapabilities,
} from './types';

export interface DetectCapabilitiesOptions {
  /** Probe metrics.k8s.io when RBAC allows reading pod metrics (default: true). */
  probeMetricsServer?: boolean;
}

async function checkAccess(
  authApi: k8s.AuthorizationV1Api,
  resourceAttributes: k8s.V1ResourceAttributes,
): Promise<boolean> {
  try {
    const res = await authApi.createSelfSubjectAccessReview({
      body: {
        apiVersion: 'authorization.k8s.io/v1',
        kind: 'SelfSubjectAccessReview',
        spec: {
          resourceAttributes,
        },
      },
    });
    return Boolean(res.status?.allowed);
  } catch (err) {
    logger.debug(
      `SelfSubjectAccessReview failed for ${resourceAttributes.verb} ${resourceAttributes.resource}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

async function checkAllVerbs(
  authApi: k8s.AuthorizationV1Api,
  verbs: readonly string[],
  baseAttributes: Omit<k8s.V1ResourceAttributes, 'verb'>,
): Promise<boolean> {
  const results = await Promise.all(
    verbs.map((verb) => checkAccess(authApi, { ...baseAttributes, verb })),
  );
  return results.every(Boolean);
}

/**
 * Inspects a TestRun CRD OpenAPI v3 schema to detect operator feature flags (§13).
 */
export function inspectTestRunCrdSchema(crd: k8s.V1CustomResourceDefinition): {
  supportsSpecArgs: boolean;
  supportsDisableInitializer: boolean;
} {
  const versions = crd.spec?.versions ?? [];
  const targetVersion =
    versions.find((v) => v.name === K6_VERSION) ??
    versions.find((v) => v.served) ??
    versions[0];

  const specProps = targetVersion?.schema?.openAPIV3Schema?.properties?.spec?.properties;
  const supportsSpecArgs = Boolean(specProps && Object.prototype.hasOwnProperty.call(specProps, 'args'));
  const initializerProps = specProps?.initializer?.properties;
  const supportsDisableInitializer = Boolean(
    initializerProps && Object.prototype.hasOwnProperty.call(initializerProps, 'disabled'),
  );

  return {
    supportsSpecArgs,
    supportsDisableInitializer,
  };
}

/**
 * Verifies whether metrics-server is reachable and responding in the given namespace.
 * Never throws when metrics-server is absent or unauthorized.
 */
export async function verifyMetricsServerAvailable(
  client: K8sClient,
  namespace: string,
  canReadPodMetrics?: boolean,
): Promise<boolean> {
  if (canReadPodMetrics === false) {
    return false;
  }

  try {
    await client.getPodMetrics(namespace);
    return true;
  } catch (err) {
    logger.debug(
      `metrics-server probe unavailable in namespace "${namespace}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Detects RBAC permissions, TestRun CRD schema capabilities, and metrics-server availability (§3.1, §13).
 * Never throws when optional capabilities are missing.
 */
export async function detectClusterCapabilities(
  client: K8sClient,
  namespace: string,
  opts: DetectCapabilitiesOptions = {},
): Promise<ClusterCapabilities> {
  const authApi = client.authApi;
  const probeMetricsServer = opts.probeMetricsServer ?? true;

  const [
    canManageTestRuns,
    canManageConfigMaps,
    canManageSecrets,
    canManagePVCs,
    canManagePods,
    canDeleteJobs,
    canReadPodsLogs,
    canListNodes,
    canListAllPods,
    canReadResourceQuotas,
    canReadLimitRanges,
    canReadEvents,
    canProxyPods,
    canReadPodMetrics,
    canReadCRD,
  ] = await Promise.all([
    checkAllVerbs(authApi, ['create', 'get', 'list', 'delete'], {
      group: K6_GROUP,
      resource: K6_PLURAL,
      namespace,
    }),
    checkAllVerbs(authApi, ['create', 'get', 'list', 'patch', 'delete'], {
      group: '',
      resource: 'configmaps',
      namespace,
    }),
    checkAllVerbs(authApi, ['create', 'get', 'list', 'patch', 'delete'], {
      group: '',
      resource: 'secrets',
      namespace,
    }),
    checkAllVerbs(authApi, ['create', 'get', 'list', 'patch', 'delete'], {
      group: '',
      resource: 'persistentvolumeclaims',
      namespace,
    }),
    checkAllVerbs(authApi, ['create', 'get', 'list', 'delete'], {
      group: '',
      resource: 'pods',
      namespace,
    }),
    checkAllVerbs(authApi, ['list', 'delete'], {
      group: 'batch',
      resource: 'jobs',
      namespace,
    }),
    checkAccess(authApi, {
      group: '',
      resource: 'pods',
      subresource: 'log',
      verb: 'get',
      namespace,
    }),
    checkAccess(authApi, {
      group: '',
      resource: 'nodes',
      verb: 'list',
    }),
    checkAccess(authApi, {
      group: '',
      resource: 'pods',
      verb: 'list',
    }),
    checkAccess(authApi, {
      group: '',
      resource: 'resourcequotas',
      verb: 'list',
      namespace,
    }),
    checkAccess(authApi, {
      group: '',
      resource: 'limitranges',
      verb: 'list',
      namespace,
    }),
    checkAccess(authApi, {
      group: '',
      resource: 'events',
      verb: 'list',
      namespace,
    }),
    checkAllVerbs(authApi, ['get', 'create'], {
      group: '',
      resource: 'pods',
      subresource: 'proxy',
      namespace,
    }),
    checkAccess(authApi, {
      group: 'metrics.k8s.io',
      resource: 'pods',
      verb: 'list',
      namespace,
    }),
    checkAccess(authApi, {
      group: 'apiextensions.k8s.io',
      resource: 'customresourcedefinitions',
      name: K6_CRD_NAME,
      verb: 'get',
    }),
  ]);

  let crdInstalled = false;
  let supportsSpecArgs = false;
  let supportsDisableInitializer = false;

  if (canReadCRD) {
    try {
      const crd = await client.apiExtensionsApi.readCustomResourceDefinition({ name: K6_CRD_NAME });
      crdInstalled = true;
      const schemaFeatures = inspectTestRunCrdSchema(crd);
      supportsSpecArgs = schemaFeatures.supportsSpecArgs;
      supportsDisableInitializer = schemaFeatures.supportsDisableInitializer;
    } catch (err) {
      if (isNotFoundError(err)) {
        crdInstalled = false;
      } else {
        // Fallback to lightweight probe if CRD read unexpectedly failed
        crdInstalled = await probeTestRunCrdViaList(client, namespace);
      }
    }
  } else {
    crdInstalled = await probeTestRunCrdViaList(client, namespace);
  }

  const metricsServerAvailable =
    canReadPodMetrics && probeMetricsServer
      ? await verifyMetricsServerAvailable(client, namespace, true)
      : false;

  return {
    canManageTestRuns,
    canManageConfigMaps,
    canManageSecrets,
    canManagePVCs,
    canManagePods,
    canDeleteJobs,
    canReadPodsLogs,
    canListNodes,
    canListAllPods,
    canReadResourceQuotas,
    canReadLimitRanges,
    canReadEvents,
    canProxyPods,
    canReadPodMetrics,
    canReadCRD,
    crdInstalled,
    supportsSpecArgs,
    supportsDisableInitializer,
    metricsServerAvailable,
  };
}

async function probeTestRunCrdViaList(client: K8sClient, namespace: string): Promise<boolean> {
  try {
    await client.listTestRuns(namespace, undefined, { limit: 1 });
    return true;
  } catch (err) {
    logger.debug(
      `TestRun CRD probe failed in namespace "${namespace}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}
