import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as k8s from '@kubernetes/client-node';
import { logger } from '../../ui/logger';
import type { PhaseTimer } from '../../ui/timing';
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
  timer?: PhaseTimer;
  /** Skip reading the disk cache (default: false). */
  bypassCache?: boolean;
  /** Directory for cached cluster capabilities (default: ~/.k6ctl/cache). */
  cacheDir?: string;
  /** Disk cache TTL in milliseconds (default: 5 minutes). */
  cacheTtlMs?: number;
}

export interface RulesReviewRequirement {
  group: string;
  resource: string;
  subresource?: string;
  verbs: readonly string[];
}

type NamespacedCapabilityKey =
  | 'canManageTestRuns'
  | 'canManageConfigMaps'
  | 'canManageSecrets'
  | 'canManagePVCs'
  | 'canManagePods'
  | 'canDeleteJobs'
  | 'canReadPodsLogs'
  | 'canReadResourceQuotas'
  | 'canReadLimitRanges'
  | 'canReadEvents'
  | 'canProxyPods'
  | 'canReadPodMetrics';

interface NamespacedCapabilitySpec extends RulesReviewRequirement {
  key: NamespacedCapabilityKey;
}

interface CapabilitiesCacheEntry {
  version: 1;
  cachedAt: number;
  server: string;
  context: string;
  namespace: string;
  probedMetricsServer: boolean;
  capabilities: ClusterCapabilities;
}

const DEFAULT_CACHE_DIR = path.join(os.homedir(), '.k6ctl', 'cache');
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const CLUSTER_CAPABILITY_KEYS: readonly (keyof ClusterCapabilities)[] = [
  'canManageTestRuns',
  'canManageConfigMaps',
  'canManageSecrets',
  'canManagePVCs',
  'canManagePods',
  'canDeleteJobs',
  'canReadPodsLogs',
  'canListNodes',
  'canListAllPods',
  'canReadResourceQuotas',
  'canReadLimitRanges',
  'canReadEvents',
  'canProxyPods',
  'canReadPodMetrics',
  'canReadCRD',
  'crdInstalled',
  'supportsSpecArgs',
  'supportsDisableInitializer',
  'metricsServerAvailable',
];

const TESTRUN_VERBS = ['create', 'get', 'list', 'delete'] as const;
const CONFIGMAP_VERBS = ['create', 'get', 'list', 'patch', 'delete'] as const;
const SECRET_VERBS = ['create', 'get', 'list', 'patch', 'delete'] as const;
const PVC_VERBS = ['create', 'get', 'list', 'patch', 'delete'] as const;
const POD_VERBS = ['create', 'get', 'list', 'delete'] as const;
const JOB_VERBS = ['list', 'delete'] as const;
const POD_PROXY_VERBS = ['get', 'create'] as const;

const NAMESPACED_CAPABILITY_SPECS: readonly NamespacedCapabilitySpec[] = [
  { key: 'canManageTestRuns', group: K6_GROUP, resource: K6_PLURAL, verbs: TESTRUN_VERBS },
  { key: 'canManageConfigMaps', group: '', resource: 'configmaps', verbs: CONFIGMAP_VERBS },
  { key: 'canManageSecrets', group: '', resource: 'secrets', verbs: SECRET_VERBS },
  { key: 'canManagePVCs', group: '', resource: 'persistentvolumeclaims', verbs: PVC_VERBS },
  { key: 'canManagePods', group: '', resource: 'pods', verbs: POD_VERBS },
  { key: 'canDeleteJobs', group: 'batch', resource: 'jobs', verbs: JOB_VERBS },
  { key: 'canReadPodsLogs', group: '', resource: 'pods', subresource: 'log', verbs: ['get'] },
  { key: 'canReadResourceQuotas', group: '', resource: 'resourcequotas', verbs: ['list'] },
  { key: 'canReadLimitRanges', group: '', resource: 'limitranges', verbs: ['list'] },
  { key: 'canReadEvents', group: '', resource: 'events', verbs: ['list'] },
  { key: 'canProxyPods', group: '', resource: 'pods', subresource: 'proxy', verbs: POD_PROXY_VERBS },
  { key: 'canReadPodMetrics', group: 'metrics.k8s.io', resource: 'pods', verbs: ['list'] },
];

const CLUSTER_SSAR_CHECKS = 2;

function countSsarChecks(specs: readonly NamespacedCapabilitySpec[]): number {
  return specs.reduce((total, spec) => total + spec.verbs.length, 0);
}

/**
 * Evaluates whether a list of SelfSubjectRulesReview resourceRules grants all required verbs.
 * Rules with non-empty resourceNames are ignored because they do not grant broad namespace access.
 */
export function evaluateRulesReview(
  rules: readonly k8s.V1ResourceRule[],
  req: RulesReviewRequirement,
): boolean {
  const target = req.subresource ? `${req.resource}/${req.subresource}` : req.resource;
  const matchingRules = rules.filter((rule) => {
    if (rule.resourceNames && rule.resourceNames.length > 0) {
      return false;
    }

    const apiGroups = rule.apiGroups ?? [];
    if (!apiGroups.includes('*') && !apiGroups.includes(req.group)) {
      return false;
    }

    const resources = rule.resources ?? [];
    if (resources.includes('*') || resources.includes(target)) {
      return true;
    }
    if (
      req.subresource &&
      (resources.includes(`${req.resource}/*`) || resources.includes(`*/${req.subresource}`))
    ) {
      return true;
    }
    return false;
  });

  return req.verbs.every((verb) =>
    matchingRules.some((rule) => {
      const verbs = rule.verbs ?? [];
      return verbs.includes('*') || verbs.includes(verb);
    }),
  );
}

function getCacheFilePath(
  cacheDir: string,
  scope: { server: string; context: string },
  namespace: string,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${scope.server}|${scope.context}|${namespace}`)
    .digest('hex')
    .slice(0, 16);
  return path.join(cacheDir, `capabilities-${hash}.json`);
}

function isValidCapabilities(value: unknown): value is ClusterCapabilities {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return CLUSTER_CAPABILITY_KEYS.every((key) => typeof obj[key] === 'boolean');
}

function hasAnyPositiveCapability(caps: ClusterCapabilities): boolean {
  return CLUSTER_CAPABILITY_KEYS.some((key) => caps[key]);
}

async function readCapabilitiesCache(
  cachePath: string,
  scope: { server: string; context: string },
  namespace: string,
  ttlMs: number,
): Promise<CapabilitiesCacheEntry | null> {
  try {
    const raw = await fs.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CapabilitiesCacheEntry> | null;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    if (parsed.version !== 1) {
      return null;
    }
    if (typeof parsed.cachedAt !== 'number' || !Number.isFinite(parsed.cachedAt)) {
      return null;
    }
    if (Date.now() - parsed.cachedAt >= ttlMs) {
      return null;
    }
    if (
      parsed.server !== scope.server ||
      parsed.context !== scope.context ||
      parsed.namespace !== namespace ||
      typeof parsed.probedMetricsServer !== 'boolean' ||
      !isValidCapabilities(parsed.capabilities)
    ) {
      return null;
    }
    return parsed as CapabilitiesCacheEntry;
  } catch {
    return null;
  }
}

async function writeCapabilitiesCache(
  cacheDir: string,
  cachePath: string,
  entry: CapabilitiesCacheEntry,
): Promise<void> {
  const tmpPath = `${cachePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(tmpPath, JSON.stringify(entry, null, 2), 'utf8');
    await fs.rename(tmpPath, cachePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    logger.debug(
      `Failed to write capabilities cache "${cachePath}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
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

async function checkNamespacedSpecsViaSsar(
  authApi: k8s.AuthorizationV1Api,
  namespace: string,
  specs: readonly NamespacedCapabilitySpec[],
): Promise<Partial<Record<NamespacedCapabilityKey, boolean>>> {
  const entries = await Promise.all(
    specs.map(async (spec) => {
      const baseAttrs: Omit<k8s.V1ResourceAttributes, 'verb'> = {
        group: spec.group,
        resource: spec.resource,
        ...(spec.subresource ? { subresource: spec.subresource } : {}),
        namespace,
      };
      const allowed =
        spec.verbs.length === 1
          ? await checkAccess(authApi, { ...baseAttrs, verb: spec.verbs[0] })
          : await checkAllVerbs(authApi, spec.verbs, baseAttrs);
      return [spec.key, allowed] as const;
    }),
  );
  return Object.fromEntries(entries) as Partial<Record<NamespacedCapabilityKey, boolean>>;
}

/**
 * Inspects a TestRun CRD OpenAPI v3 schema to detect operator feature flags (§13).
 */
export function inspectTestRunCrdSchema(crd: k8s.V1CustomResourceDefinition): {
  supportsSpecArgs: boolean;
  supportsDisableInitializer: boolean;
} {
  const versions = crd?.spec?.versions ?? [];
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
  const probeMetricsServer = opts.probeMetricsServer ?? true;
  const timer = opts.timer;
  const bypassCache = opts.bypassCache ?? false;
  const cacheDir = opts.cacheDir ?? DEFAULT_CACHE_DIR;
  const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

  const scope = typeof client.getCacheScope === 'function' ? client.getCacheScope() : null;
  const cachePath = scope ? getCacheFilePath(cacheDir, scope, namespace) : null;

  if (!bypassCache && scope && cachePath) {
    const startNs = process.hrtime.bigint();
    const cached = await readCapabilitiesCache(cachePath, scope, namespace, cacheTtlMs);
    const cacheReadMs = Number(process.hrtime.bigint() - startNs) / 1e6;

    if (cached) {
      if (probeMetricsServer && !cached.probedMetricsServer && cached.capabilities.canReadPodMetrics) {
        logger.debug(
          `Using cached cluster capabilities for ${scope.context}/${namespace} (upgrading metrics-server probe)`,
        );
        const metricsServerAvailable = await (timer
          ? timer.measure('k8s.capabilities.metricsProbe', () =>
              verifyMetricsServerAvailable(client, namespace, true),
            )
          : verifyMetricsServerAvailable(client, namespace, true));

        const upgraded: ClusterCapabilities = {
          ...cached.capabilities,
          metricsServerAvailable,
        };
        await writeCapabilitiesCache(cacheDir, cachePath, {
          ...cached,
          probedMetricsServer: true,
          capabilities: upgraded,
        });
        return upgraded;
      }

      timer?.record('k8s.capabilities.cacheHit', cacheReadMs);
      logger.debug(`Using cached cluster capabilities for ${scope.context}/${namespace}`);
      return cached.capabilities;
    }
  }

  const authApi = client.authApi;

  const detectRbac = async (): Promise<
    Record<NamespacedCapabilityKey, boolean> & {
      canListNodes: boolean;
      canListAllPods: boolean;
    }
  > => {
    const hasSsrr = typeof authApi.createSelfSubjectRulesReview === 'function';

    if (hasSsrr) {
      const runSsrrAndClusterSsars = () =>
        Promise.all([
          authApi
            .createSelfSubjectRulesReview({
              body: {
                apiVersion: 'authorization.k8s.io/v1',
                kind: 'SelfSubjectRulesReview',
                spec: { namespace },
              },
            })
            .then(
              (res) => ({ ok: true as const, res }),
              (err: unknown) => ({ ok: false as const, err }),
            ),
          checkAccess(authApi, { group: '', resource: 'nodes', verb: 'list' }),
          checkAccess(authApi, { group: '', resource: 'pods', verb: 'list' }),
        ]);

      const [ssrrOutcome, canListNodes, canListAllPods] = await (timer
        ? timer.measure('k8s.capabilities.ssrr', runSsrrAndClusterSsars)
        : runSsrrAndClusterSsars());

      if (ssrrOutcome.ok && ssrrOutcome.res?.status && Array.isArray(ssrrOutcome.res.status.resourceRules)) {
        const rules = ssrrOutcome.res.status.resourceRules;
        const namespaced = {} as Record<NamespacedCapabilityKey, boolean>;
        for (const spec of NAMESPACED_CAPABILITY_SPECS) {
          namespaced[spec.key] = evaluateRulesReview(rules, spec);
        }

        if (ssrrOutcome.res.status.incomplete === true) {
          const remainingSpecs = NAMESPACED_CAPABILITY_SPECS.filter((spec) => !namespaced[spec.key]);
          if (remainingSpecs.length > 0) {
            const fallbackCount = countSsarChecks(remainingSpecs);
            const fallbackResults = await (timer
              ? timer.measure(`k8s.capabilities.ssar(${fallbackCount})`, () =>
                  checkNamespacedSpecsViaSsar(authApi, namespace, remainingSpecs),
                )
              : checkNamespacedSpecsViaSsar(authApi, namespace, remainingSpecs));
            Object.assign(namespaced, fallbackResults);
          }
        }

        return { ...namespaced, canListNodes, canListAllPods };
      }

      if (!ssrrOutcome.ok) {
        logger.debug(
          `SelfSubjectRulesReview failed in namespace "${namespace}", falling back to SSAR: ${
            ssrrOutcome.err instanceof Error ? ssrrOutcome.err.message : String(ssrrOutcome.err)
          }`,
        );
      }

      const fallbackCount = countSsarChecks(NAMESPACED_CAPABILITY_SPECS);
      const fallbackResults = await (timer
        ? timer.measure(`k8s.capabilities.ssar(${fallbackCount})`, () =>
            checkNamespacedSpecsViaSsar(authApi, namespace, NAMESPACED_CAPABILITY_SPECS),
          )
        : checkNamespacedSpecsViaSsar(authApi, namespace, NAMESPACED_CAPABILITY_SPECS));

      return {
        ...(fallbackResults as Record<NamespacedCapabilityKey, boolean>),
        canListNodes,
        canListAllPods,
      };
    }

    const totalChecks = countSsarChecks(NAMESPACED_CAPABILITY_SPECS) + CLUSTER_SSAR_CHECKS;
    const runAllSsars = () =>
      Promise.all([
        checkNamespacedSpecsViaSsar(authApi, namespace, NAMESPACED_CAPABILITY_SPECS),
        checkAccess(authApi, { group: '', resource: 'nodes', verb: 'list' }),
        checkAccess(authApi, { group: '', resource: 'pods', verb: 'list' }),
      ]);

    const [namespaced, canListNodes, canListAllPods] = await (timer
      ? timer.measure(`k8s.capabilities.ssar(${totalChecks})`, runAllSsars)
      : runAllSsars());

    return {
      ...(namespaced as Record<NamespacedCapabilityKey, boolean>),
      canListNodes,
      canListAllPods,
    };
  };

  const inspectCrd = async (): Promise<{
    canReadCRD: boolean;
    crdInstalled: boolean;
    supportsSpecArgs: boolean;
    supportsDisableInitializer: boolean;
  }> => {
    try {
      const crd = await client.apiExtensionsApi.readCustomResourceDefinition({ name: K6_CRD_NAME });
      const schemaFeatures = inspectTestRunCrdSchema(crd);
      return {
        canReadCRD: true,
        crdInstalled: true,
        supportsSpecArgs: schemaFeatures.supportsSpecArgs,
        supportsDisableInitializer: schemaFeatures.supportsDisableInitializer,
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        return {
          canReadCRD: true,
          crdInstalled: false,
          supportsSpecArgs: false,
          supportsDisableInitializer: false,
        };
      }
      const crdInstalled = await probeTestRunCrdViaList(client, namespace);
      return {
        canReadCRD: false,
        crdInstalled,
        supportsSpecArgs: false,
        supportsDisableInitializer: false,
      };
    }
  };

  const [rbac, crdInfo] = await Promise.all([
    detectRbac(),
    timer ? timer.measure('k8s.capabilities.crd', inspectCrd) : inspectCrd(),
  ]);

  const metricsServerAvailable =
    rbac.canReadPodMetrics && probeMetricsServer
      ? await (timer
          ? timer.measure('k8s.capabilities.metricsProbe', () =>
              verifyMetricsServerAvailable(client, namespace, true),
            )
          : verifyMetricsServerAvailable(client, namespace, true))
      : false;

  const capabilities: ClusterCapabilities = {
    canManageTestRuns: rbac.canManageTestRuns,
    canManageConfigMaps: rbac.canManageConfigMaps,
    canManageSecrets: rbac.canManageSecrets,
    canManagePVCs: rbac.canManagePVCs,
    canManagePods: rbac.canManagePods,
    canDeleteJobs: rbac.canDeleteJobs,
    canReadPodsLogs: rbac.canReadPodsLogs,
    canListNodes: rbac.canListNodes,
    canListAllPods: rbac.canListAllPods,
    canReadResourceQuotas: rbac.canReadResourceQuotas,
    canReadLimitRanges: rbac.canReadLimitRanges,
    canReadEvents: rbac.canReadEvents,
    canProxyPods: rbac.canProxyPods,
    canReadPodMetrics: rbac.canReadPodMetrics,
    canReadCRD: crdInfo.canReadCRD,
    crdInstalled: crdInfo.crdInstalled,
    supportsSpecArgs: crdInfo.supportsSpecArgs,
    supportsDisableInitializer: crdInfo.supportsDisableInitializer,
    metricsServerAvailable,
  };

  if (scope && cachePath && hasAnyPositiveCapability(capabilities)) {
    await writeCapabilitiesCache(cacheDir, cachePath, {
      version: 1,
      cachedAt: Date.now(),
      server: scope.server,
      context: scope.context,
      namespace,
      probedMetricsServer: probeMetricsServer,
      capabilities,
    });
  }

  return capabilities;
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
