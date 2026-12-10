import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { PassThrough, Readable, type Writable } from 'node:stream';
import * as k8s from '@kubernetes/client-node';
import { ClusterError, TimeoutError } from '../errors';
import { parseK8sCpuToMillis, parseK8sMemoryToBytes } from '../units';
import { logger } from '../../ui/logger';
import {
  K6_GROUP,
  K6_PLURAL,
  K6_VERSION,
  LABEL_MANAGED_BY,
  LABEL_ROLE,
  MANAGED_BY_VALUE,
  type OwnerReferenceInput,
  type PodMetricSample,
  type TestRunResource,
} from './types';

export interface K8sClientDependencies {
  kubeConfig?: k8s.KubeConfig;
  context?: string;
  coreApi?: k8s.CoreV1Api;
  batchApi?: k8s.BatchV1Api;
  customApi?: k8s.CustomObjectsApi;
  authApi?: k8s.AuthorizationV1Api;
  apiExtensionsApi?: k8s.ApiextensionsV1Api;
  metrics?: k8s.Metrics;
  log?: k8s.Log;
  exec?: k8s.Exec;
  watch?: k8s.Watch;
}

export interface GetPodLogsOptions {
  container?: string;
  tailLines?: number;
  sinceSeconds?: number;
  timestamps?: boolean;
  previous?: boolean;
  limitBytes?: number;
}

export interface CreatePVCWithArchiveParams {
  name: string;
  namespace: string;
  filename: string;
  archiveBuffer: Buffer;
  storageClass?: string;
  accessMode?: 'ReadWriteOnce' | 'ReadOnlyMany' | 'ReadWriteMany' | 'ReadWriteOncePod';
  uploaderImage?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  runnerPodSpec?: {
    nodeSelector?: Record<string, string>;
    tolerations?: Array<Record<string, unknown>>;
    affinity?: Record<string, unknown>;
    imagePullSecrets?: Array<string | { name: string }>;
    securityContext?: Record<string, unknown>;
  };
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface ManagedResources {
  testRuns: TestRunResource[];
  configMaps: k8s.V1ConfigMap[];
  pvcs: k8s.V1PersistentVolumeClaim[];
  secrets: k8s.V1Secret[];
  pods: k8s.V1Pod[];
}

const FATAL_WAITING_REASONS = new Set([
  'ImagePullBackOff',
  'ErrImagePull',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError',
  'CrashLoopBackOff',
]);

export function extractHttpStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') {
    return undefined;
  }
  const obj = err as Record<string, unknown>;
  if (typeof obj.code === 'number') return obj.code;
  if (typeof obj.statusCode === 'number') return obj.statusCode;

  const response = obj.response as Record<string, unknown> | undefined;
  if (response && typeof response.statusCode === 'number') {
    return response.statusCode;
  }

  const body = obj.body as Record<string, unknown> | string | undefined;
  if (body && typeof body === 'object' && typeof body.code === 'number') {
    return body.code;
  }
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body) as { code?: unknown };
      if (typeof parsed.code === 'number') return parsed.code;
    } catch {
      // ignore non-JSON body
    }
  }

  if (typeof obj.message === 'string') {
    const match = /HTTP-Code:\s*(\d{3})/.exec(obj.message);
    if (match) return Number(match[1]);
  }

  return undefined;
}

export function isNotFoundError(err: unknown): boolean {
  return extractHttpStatusCode(err) === 404;
}

export function isForbiddenError(err: unknown): boolean {
  return extractHttpStatusCode(err) === 403;
}

export function isGoneError(err: unknown): boolean {
  return extractHttpStatusCode(err) === 410;
}

function extractApiErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    const body = obj.body;
    if (body && typeof body === 'object' && typeof (body as Record<string, unknown>).message === 'string') {
      return (body as Record<string, unknown>).message as string;
    }
    if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body) as { message?: unknown };
        if (typeof parsed.message === 'string' && parsed.message.length > 0) {
          return parsed.message;
        }
      } catch {
        // ignore
      }
    }
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function wrapClusterError(action: string, err: unknown, hint?: string): ClusterError {
  if (err instanceof ClusterError) {
    return err;
  }
  const statusCode = extractHttpStatusCode(err);
  const detail = extractApiErrorMessage(err);
  const codeSuffix = statusCode !== undefined ? ` (HTTP ${statusCode})` : '';
  return new ClusterError(`${action}${codeSuffix}: ${detail}`, {
    cause: err,
    hint,
    details: statusCode !== undefined ? { statusCode } : undefined,
  });
}

function normalizeImagePullSecrets(
  secrets?: Array<string | { name: string }>,
): k8s.V1LocalObjectReference[] | undefined {
  if (!secrets || secrets.length === 0) return undefined;
  return secrets.map((s) => (typeof s === 'string' ? { name: s } : { name: s.name }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const EXEC_AUTH_DEDUP_WRAPPED = Symbol('k6ctl.execAuthDedupWrapped');
const CREATE_AGENT_WRAPPED = Symbol('k6ctl.createAgentWrapped');
const KUBECONFIG_CLEANUP = Symbol('k6ctl.kubeConfigCleanup');

interface AuthenticatorLike {
  getCredential?: ((user?: { name?: string }, ...rest: unknown[]) => Promise<unknown> | unknown) & {
    [EXEC_AUTH_DEDUP_WRAPPED]?: boolean;
  };
}

interface ClusterLike {
  server?: string;
  skipTLSVerify?: boolean;
  proxyUrl?: string;
}

type CreateAgentFn = ((
  cluster: ClusterLike | null | undefined,
  agentOptions: https.AgentOptions | undefined,
) => http.Agent | https.Agent) & {
  [CREATE_AGENT_WRAPPED]?: boolean;
};

interface OptimizableKubeConfig {
  authenticators?: unknown[];
  custom_authenticators?: unknown[];
  createAgent?: CreateAgentFn;
  [KUBECONFIG_CLEANUP]?: () => void;
}

function updateHashValue(hash: crypto.Hash, label: string, value: unknown): void {
  hash.update(label);
  hash.update(':');
  if (value === undefined) {
    hash.update('undefined');
  } else if (value === null) {
    hash.update('null');
  } else if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    hash.update(`${typeof value}=${String(value)}`);
  } else if (Buffer.isBuffer(value)) {
    hash.update('buf=');
    hash.update(value);
  } else if (ArrayBuffer.isView(value)) {
    hash.update('view=');
    hash.update(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  } else if (Array.isArray(value)) {
    hash.update(`arr[${value.length}]=`);
    for (let i = 0; i < value.length; i++) {
      updateHashValue(hash, String(i), value[i]);
    }
  } else if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    hash.update(`obj{${keys.length}}=`);
    for (const k of keys) {
      updateHashValue(hash, k, record[k]);
    }
  } else {
    hash.update(String(value));
  }
  hash.update('\0');
}

function buildAgentCacheKey(
  cluster: ClusterLike | null | undefined,
  agentOptions: https.AgentOptions | undefined,
): string {
  const hash = crypto.createHash('sha256');
  updateHashValue(hash, 'server', cluster?.server ?? '');
  updateHashValue(hash, 'rejectUnauthorized', agentOptions?.rejectUnauthorized);
  updateHashValue(hash, 'servername', agentOptions?.servername);
  updateHashValue(hash, 'ca', agentOptions?.ca);
  updateHashValue(hash, 'cert', agentOptions?.cert);
  updateHashValue(hash, 'key', agentOptions?.key);
  updateHashValue(hash, 'pfx', agentOptions?.pfx);
  updateHashValue(hash, 'passphrase', agentOptions?.passphrase);
  return hash.digest('hex');
}

/**
 * Wraps a KubeConfig with in-flight ExecAuth deduplication and HTTP/HTTPS keep-alive agent reuse.
 * Returns a cleanup callback that destroys cached agents.
 */
export function optimizeKubeConfig(kc: k8s.KubeConfig): () => void {
  if (!kc || typeof kc !== 'object') {
    return () => {};
  }

  const target = kc as unknown as OptimizableKubeConfig;

  // Deduplicate concurrent credential fetches (e.g. ExecAuth subprocesses) per user
  const authLists = [target.authenticators, target.custom_authenticators];
  for (const list of authLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const auth = item as AuthenticatorLike;
      if (typeof auth.getCredential !== 'function' || auth.getCredential[EXEC_AUTH_DEDUP_WRAPPED]) {
        continue;
      }

      const originalGetCredential = auth.getCredential;
      const inFlight = new Map<string, Promise<unknown>>();
      const dedupedGetCredential = function (
        this: unknown,
        user?: { name?: string },
        ...rest: unknown[]
      ): Promise<unknown> {
        const key = user?.name ?? '__default__';
        const existing = inFlight.get(key);
        if (existing) {
          return existing;
        }

        let raw: unknown;
        try {
          raw = originalGetCredential.call(this, user, ...rest);
        } catch (err) {
          return Promise.reject(err);
        }

        const promise = Promise.resolve(raw).finally(() => {
          if (inFlight.get(key) === promise) {
            inFlight.delete(key);
          }
        });
        inFlight.set(key, promise);
        return promise;
      } as NonNullable<AuthenticatorLike['getCredential']>;

      dedupedGetCredential[EXEC_AUTH_DEDUP_WRAPPED] = true;
      auth.getCredential = dedupedGetCredential;
    }
  }

  // Reuse keep-alive HTTP/HTTPS agents across API calls on the same KubeConfig
  if (typeof target.createAgent === 'function') {
    if (target.createAgent[CREATE_AGENT_WRAPPED]) {
      return target[KUBECONFIG_CLEANUP] ?? (() => {});
    }

    const originalCreateAgent = target.createAgent;
    const agents = new Map<string, http.Agent | https.Agent>();

    const cachedCreateAgent = function (
      this: unknown,
      cluster: ClusterLike | null | undefined,
      agentOptions: https.AgentOptions | undefined,
    ): http.Agent | https.Agent {
      if (cluster?.proxyUrl) {
        return originalCreateAgent.call(this, cluster, agentOptions);
      }
      if (cluster?.server?.startsWith('http:') && !cluster.skipTLSVerify) {
        return originalCreateAgent.call(this, cluster, agentOptions);
      }

      const key = buildAgentCacheKey(cluster, agentOptions);
      const cached = agents.get(key);
      if (cached) {
        return cached;
      }

      const opts: https.AgentOptions = {
        ...(agentOptions ?? {}),
        keepAlive: true,
        keepAliveMsecs: 15_000,
        maxSockets: 16,
      };
      const agent =
        cluster?.server?.startsWith('http:') && cluster.skipTLSVerify
          ? new http.Agent(opts)
          : new https.Agent(opts);

      agents.set(key, agent);
      return agent;
    } as CreateAgentFn;

    cachedCreateAgent[CREATE_AGENT_WRAPPED] = true;
    target.createAgent = cachedCreateAgent;

    const cleanup = (): void => {
      for (const agent of agents.values()) {
        agent.destroy();
      }
      agents.clear();
    };
    target[KUBECONFIG_CLEANUP] = cleanup;
    return cleanup;
  }

  return target[KUBECONFIG_CLEANUP] ?? (() => {});
}

export class K8sClient {
  private kc?: k8s.KubeConfig;
  private cleanupKubeConfig?: () => void;
  private _coreApi?: k8s.CoreV1Api;
  private _batchApi?: k8s.BatchV1Api;
  private _customApi?: k8s.CustomObjectsApi;
  private _authApi?: k8s.AuthorizationV1Api;
  private _apiExtensionsApi?: k8s.ApiextensionsV1Api;
  private _metrics?: k8s.Metrics;
  private _log?: k8s.Log;
  private _exec?: k8s.Exec;
  private _watch?: k8s.Watch;

  constructor(deps: K8sClientDependencies = {}) {
    this._coreApi = deps.coreApi;
    this._batchApi = deps.batchApi;
    this._customApi = deps.customApi;
    this._authApi = deps.authApi;
    this._apiExtensionsApi = deps.apiExtensionsApi;
    this._metrics = deps.metrics;
    this._log = deps.log;
    this._exec = deps.exec;
    this._watch = deps.watch;

    if (deps.kubeConfig) {
      if (deps.context) {
        this.applyContext(deps.kubeConfig, deps.context);
      }
      this.kc = deps.kubeConfig;
      this.cleanupKubeConfig = optimizeKubeConfig(this.kc);
    } else if (deps.context) {
      const kc = new k8s.KubeConfig();
      try {
        kc.loadFromDefault();
      } catch (err) {
        throw wrapClusterError('Failed to load kubeconfig', err);
      }
      this.applyContext(kc, deps.context);
      this.kc = kc;
      this.cleanupKubeConfig = optimizeKubeConfig(kc);
    }
  }

  private applyContext(kc: k8s.KubeConfig, contextName: string): void {
    const found = kc.getContextObject(contextName);
    if (!found) {
      const available = kc.getContexts().map((c) => c.name);
      throw new ClusterError(
        `Kubernetes context "${contextName}" not found in kubeconfig.${
          available.length > 0 ? ` Available contexts: ${available.join(', ')}.` : ''
        }`,
        {
          hint: 'Run "kubectl config get-contexts" to inspect available contexts.',
          details: { context: contextName, availableContexts: available },
        },
      );
    }
    kc.setCurrentContext(contextName);
  }

  getKubeConfig(): k8s.KubeConfig {
    if (!this.kc) {
      const kc = new k8s.KubeConfig();
      try {
        kc.loadFromDefault();
      } catch (err) {
        throw wrapClusterError('Failed to load kubeconfig', err);
      }
      this.kc = kc;
      this.cleanupKubeConfig = optimizeKubeConfig(kc);
    }
    return this.kc;
  }

  close(): void {
    this.cleanupKubeConfig?.();
  }

  get coreApi(): k8s.CoreV1Api {
    if (!this._coreApi) {
      this._coreApi = this.getKubeConfig().makeApiClient(k8s.CoreV1Api);
    }
    return this._coreApi;
  }

  get batchApi(): k8s.BatchV1Api {
    if (!this._batchApi) {
      this._batchApi = this.getKubeConfig().makeApiClient(k8s.BatchV1Api);
    }
    return this._batchApi;
  }

  get customApi(): k8s.CustomObjectsApi {
    if (!this._customApi) {
      this._customApi = this.getKubeConfig().makeApiClient(k8s.CustomObjectsApi);
    }
    return this._customApi;
  }

  get authApi(): k8s.AuthorizationV1Api {
    if (!this._authApi) {
      this._authApi = this.getKubeConfig().makeApiClient(k8s.AuthorizationV1Api);
    }
    return this._authApi;
  }

  get apiExtensionsApi(): k8s.ApiextensionsV1Api {
    if (!this._apiExtensionsApi) {
      this._apiExtensionsApi = this.getKubeConfig().makeApiClient(k8s.ApiextensionsV1Api);
    }
    return this._apiExtensionsApi;
  }

  get metrics(): k8s.Metrics {
    if (!this._metrics) {
      this._metrics = new k8s.Metrics(this.getKubeConfig());
    }
    return this._metrics;
  }

  get log(): k8s.Log {
    if (!this._log) {
      this._log = new k8s.Log(this.getKubeConfig());
    }
    return this._log;
  }

  get exec(): k8s.Exec {
    if (!this._exec) {
      this._exec = new k8s.Exec(this.getKubeConfig());
    }
    return this._exec;
  }

  get watch(): k8s.Watch {
    if (!this._watch) {
      this._watch = new k8s.Watch(this.getKubeConfig());
    }
    return this._watch;
  }

  // --- Context ---

  getCurrentContext(): string {
    return this.getKubeConfig().getCurrentContext() || 'default';
  }

  getClusterServer(): string | undefined {
    return this.getKubeConfig().getCurrentCluster()?.server;
  }

  getCacheScope(): { server: string; context: string } | null {
    if (
      !this.kc &&
      (this._coreApi ||
        this._batchApi ||
        this._customApi ||
        this._authApi ||
        this._apiExtensionsApi ||
        this._metrics)
    ) {
      return null;
    }

    try {
      const kc = this.getKubeConfig();
      const server = kc.getCurrentCluster()?.server;
      if (!server) {
        return null;
      }
      const context = kc.getCurrentContext() || 'default';
      return { server, context };
    } catch {
      return null;
    }
  }

  // --- TestRuns ---

  async createTestRun(manifest: TestRunResource, namespace?: string): Promise<TestRunResource> {
    const ns = namespace ?? manifest.metadata.namespace ?? 'default';
    try {
      const res = await this.customApi.createNamespacedCustomObject({
        group: K6_GROUP,
        version: K6_VERSION,
        namespace: ns,
        plural: K6_PLURAL,
        body: manifest,
      });
      return res as TestRunResource;
    } catch (err) {
      throw wrapClusterError(`Failed to create TestRun "${manifest.metadata.name}" in namespace "${ns}"`, err);
    }
  }

  async getTestRun(name: string, namespace: string): Promise<TestRunResource | null> {
    try {
      const res = await this.customApi.getNamespacedCustomObject({
        group: K6_GROUP,
        version: K6_VERSION,
        namespace,
        plural: K6_PLURAL,
        name,
      });
      return res as TestRunResource;
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw wrapClusterError(`Failed to get TestRun "${name}" in namespace "${namespace}"`, err);
    }
  }

  async listTestRuns(
    namespace?: string,
    labelSelector?: string,
    opts: { limit?: number } = {},
  ): Promise<TestRunResource[]> {
    try {
      const res =
        namespace === undefined
          ? await this.customApi.listClusterCustomObject({
              group: K6_GROUP,
              version: K6_VERSION,
              plural: K6_PLURAL,
              ...(labelSelector ? { labelSelector } : {}),
              ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
            })
          : await this.customApi.listNamespacedCustomObject({
              group: K6_GROUP,
              version: K6_VERSION,
              namespace,
              plural: K6_PLURAL,
              ...(labelSelector ? { labelSelector } : {}),
              ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
            });
      const items = (res as { items?: TestRunResource[] } | undefined)?.items;
      return Array.isArray(items) ? items : [];
    } catch (err) {
      const scope = namespace === undefined ? 'all namespaces' : `namespace "${namespace}"`;
      throw wrapClusterError(`Failed to list TestRuns in ${scope}`, err);
    }
  }

  async deleteTestRun(name: string, namespace: string): Promise<boolean> {
    try {
      await this.customApi.deleteNamespacedCustomObject({
        group: K6_GROUP,
        version: K6_VERSION,
        namespace,
        plural: K6_PLURAL,
        name,
      });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      throw wrapClusterError(`Failed to delete TestRun "${name}" in namespace "${namespace}"`, err);
    }
  }

  async patchTestRunAnnotations(
    name: string,
    namespace: string,
    annotations: Record<string, string | null>,
  ): Promise<TestRunResource> {
    try {
      const res = await this.customApi.patchNamespacedCustomObject(
        {
          group: K6_GROUP,
          version: K6_VERSION,
          namespace,
          plural: K6_PLURAL,
          name,
          body: { metadata: { annotations } },
        },
        k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch),
      );
      return res as TestRunResource;
    } catch (err) {
      throw wrapClusterError(`Failed to patch annotations on TestRun "${name}" in namespace "${namespace}"`, err);
    }
  }

  // --- Pods, Jobs, Events ---

  async listPodsForRun(runName: string, namespace: string): Promise<k8s.V1Pod[]> {
    try {
      const res = await this.coreApi.listNamespacedPod({
        namespace,
        labelSelector: `k6_cr=${runName}`,
      });
      return res.items ?? [];
    } catch (err) {
      throw wrapClusterError(`Failed to list pods for TestRun "${runName}" in namespace "${namespace}"`, err);
    }
  }

  async listAllPods(
    namespace?: string,
    labelSelector?: string,
    opts: { fieldSelector?: string } = {},
  ): Promise<k8s.V1Pod[]> {
    try {
      const res =
        namespace !== undefined
          ? await this.coreApi.listNamespacedPod({
              namespace,
              ...(labelSelector ? { labelSelector } : {}),
              ...(opts.fieldSelector ? { fieldSelector: opts.fieldSelector } : {}),
            })
          : await this.coreApi.listPodForAllNamespaces({
              ...(labelSelector ? { labelSelector } : {}),
              ...(opts.fieldSelector ? { fieldSelector: opts.fieldSelector } : {}),
            });
      return res.items ?? [];
    } catch (err) {
      const scope = namespace === undefined ? 'all namespaces' : `namespace "${namespace}"`;
      throw wrapClusterError(`Failed to list pods in ${scope}`, err);
    }
  }

  async getPod(name: string, namespace: string): Promise<k8s.V1Pod | null> {
    try {
      return await this.coreApi.readNamespacedPod({ name, namespace });
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw wrapClusterError(`Failed to get pod "${name}" in namespace "${namespace}"`, err);
    }
  }

  async deletePod(name: string, namespace: string): Promise<boolean> {
    try {
      await this.coreApi.deleteNamespacedPod({ name, namespace });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      throw wrapClusterError(`Failed to delete pod "${name}" in namespace "${namespace}"`, err);
    }
  }

  async getPodLogs(
    podName: string,
    namespace: string,
    opts: GetPodLogsOptions = {},
  ): Promise<string> {
    try {
      return await this.coreApi.readNamespacedPodLog({
        name: podName,
        namespace,
        ...(opts.container ? { container: opts.container } : {}),
        ...(opts.tailLines !== undefined ? { tailLines: opts.tailLines } : {}),
        ...(opts.sinceSeconds !== undefined ? { sinceSeconds: opts.sinceSeconds } : {}),
        ...(opts.timestamps !== undefined ? { timestamps: opts.timestamps } : {}),
        ...(opts.previous !== undefined ? { previous: opts.previous } : {}),
        ...(opts.limitBytes !== undefined ? { limitBytes: opts.limitBytes } : {}),
      });
    } catch (err) {
      throw wrapClusterError(`Failed to read logs for pod "${podName}" in namespace "${namespace}"`, err);
    }
  }

  async streamPodLogs(
    podName: string,
    namespace: string,
    container: string | undefined,
    writableStream: NodeJS.WritableStream,
    opts: k8s.LogOptions = {},
  ): Promise<AbortController> {
    try {
      return await this.log.log(
        namespace,
        podName,
        container ?? '',
        writableStream as Writable,
        opts,
      );
    } catch (err) {
      throw wrapClusterError(`Failed to stream logs for pod "${podName}" in namespace "${namespace}"`, err);
    }
  }

  async listJobsForRun(runName: string, namespace: string): Promise<k8s.V1Job[]> {
    try {
      const res = await this.batchApi.listNamespacedJob({
        namespace,
        labelSelector: `k6_cr=${runName}`,
      });
      return res.items ?? [];
    } catch (err) {
      throw wrapClusterError(`Failed to list jobs for TestRun "${runName}" in namespace "${namespace}"`, err);
    }
  }

  async deleteJob(
    name: string,
    namespace: string,
    propagationPolicy: 'Background' | 'Foreground' | 'Orphan' = 'Background',
  ): Promise<boolean> {
    try {
      await this.batchApi.deleteNamespacedJob({
        name,
        namespace,
        propagationPolicy,
      });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      throw wrapClusterError(`Failed to delete job "${name}" in namespace "${namespace}"`, err);
    }
  }

  async listEvents(namespace: string, fieldSelector?: string): Promise<k8s.CoreV1Event[]> {
    try {
      const res = await this.coreApi.listNamespacedEvent({
        namespace,
        ...(fieldSelector ? { fieldSelector } : {}),
      });
      return res.items ?? [];
    } catch (err) {
      throw wrapClusterError(`Failed to list events in namespace "${namespace}"`, err);
    }
  }

  // --- Storage & Secrets ---

  async createConfigMap(
    name: string,
    namespace: string,
    filename: string,
    fileBuffer: Buffer,
    labels: Record<string, string> = {},
    annotations: Record<string, string> = {},
  ): Promise<k8s.V1ConfigMap> {
    const body: k8s.V1ConfigMap = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name,
        namespace,
        ...(Object.keys(labels).length > 0 ? { labels } : {}),
        ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
      },
      binaryData: {
        [filename]: fileBuffer.toString('base64'),
      },
    };
    try {
      return await this.coreApi.createNamespacedConfigMap({ namespace, body });
    } catch (err) {
      throw wrapClusterError(`Failed to create ConfigMap "${name}" in namespace "${namespace}"`, err);
    }
  }

  async deleteConfigMap(name: string, namespace: string): Promise<boolean> {
    try {
      await this.coreApi.deleteNamespacedConfigMap({ name, namespace });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      throw wrapClusterError(`Failed to delete ConfigMap "${name}" in namespace "${namespace}"`, err);
    }
  }

  async createEphemeralSecret(
    name: string,
    namespace: string,
    data: Record<string, string>,
    labels: Record<string, string> = {},
    annotations: Record<string, string> = {},
  ): Promise<k8s.V1Secret> {
    const body: k8s.V1Secret = {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      metadata: {
        name,
        namespace,
        ...(Object.keys(labels).length > 0 ? { labels } : {}),
        ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
      },
      stringData: { ...data },
    };
    try {
      return await this.coreApi.createNamespacedSecret({ namespace, body });
    } catch (err) {
      throw wrapClusterError(`Failed to create Secret "${name}" in namespace "${namespace}"`, err);
    }
  }

  async deleteSecret(name: string, namespace: string): Promise<boolean> {
    try {
      await this.coreApi.deleteNamespacedSecret({ name, namespace });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      throw wrapClusterError(`Failed to delete Secret "${name}" in namespace "${namespace}"`, err);
    }
  }

  /**
   * Creates a PVC, uploads the archive via an ephemeral uploader pod inheriting runner scheduling/security fields,
   * and guarantees cleanup of the uploader pod (and orphan PVC on error) in finally (§11, fix B6).
   */
  async createPVCWithArchive(params: CreatePVCWithArchiveParams): Promise<k8s.V1PersistentVolumeClaim> {
    const {
      name,
      namespace,
      filename,
      archiveBuffer,
      storageClass,
      accessMode = 'ReadWriteOnce',
      uploaderImage = 'busybox:1.36',
      labels = {},
      annotations = {},
      runnerPodSpec,
      startupTimeoutMs = 90_000,
      pollIntervalMs = 1_000,
    } = params;

    const storageMi = Math.max(10, Math.ceil((archiveBuffer.byteLength * 2) / (1024 * 1024)));
    const pvcBody: k8s.V1PersistentVolumeClaim = {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name,
        namespace,
        ...(Object.keys(labels).length > 0 ? { labels } : {}),
        ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
      },
      spec: {
        accessModes: [accessMode],
        ...(storageClass ? { storageClassName: storageClass } : {}),
        resources: {
          requests: { storage: `${storageMi}Mi` },
        },
      },
    };

    const uploaderPodName = `archive-uploader-${crypto.randomBytes(4).toString('hex')}`;
    const uploaderLabels: Record<string, string> = {
      ...labels,
      [LABEL_MANAGED_BY]: MANAGED_BY_VALUE,
      [LABEL_ROLE]: 'uploader',
    };

    const podSpec: k8s.V1PodSpec = {
      restartPolicy: 'Never',
      containers: [
        {
          name: 'uploader',
          image: uploaderImage,
          command: ['sleep', '3600'],
          volumeMounts: [{ name: 'test-volume', mountPath: '/test' }],
        },
      ],
      volumes: [
        {
          name: 'test-volume',
          persistentVolumeClaim: { claimName: name },
        },
      ],
    };

    if (runnerPodSpec?.nodeSelector && Object.keys(runnerPodSpec.nodeSelector).length > 0) {
      podSpec.nodeSelector = { ...runnerPodSpec.nodeSelector };
    }
    if (runnerPodSpec?.tolerations && runnerPodSpec.tolerations.length > 0) {
      podSpec.tolerations = runnerPodSpec.tolerations as unknown as k8s.V1Toleration[];
    }
    if (runnerPodSpec?.affinity && Object.keys(runnerPodSpec.affinity).length > 0) {
      podSpec.affinity = runnerPodSpec.affinity as unknown as k8s.V1Affinity;
    }
    const pullSecrets = normalizeImagePullSecrets(runnerPodSpec?.imagePullSecrets);
    if (pullSecrets) {
      podSpec.imagePullSecrets = pullSecrets;
    }
    if (runnerPodSpec?.securityContext && Object.keys(runnerPodSpec.securityContext).length > 0) {
      podSpec.securityContext = runnerPodSpec.securityContext as unknown as k8s.V1PodSecurityContext;
    }

    const uploaderPod: k8s.V1Pod = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: uploaderPodName,
        namespace,
        labels: uploaderLabels,
      },
      spec: podSpec,
    };

    let pvcCreated = false;
    let podCreated = false;
    let succeeded = false;
    let createdPvc: k8s.V1PersistentVolumeClaim;

    try {
      try {
        createdPvc = await this.coreApi.createNamespacedPersistentVolumeClaim({
          namespace,
          body: pvcBody,
        });
        pvcCreated = true;
      } catch (err) {
        throw wrapClusterError(`Failed to create PVC "${name}" in namespace "${namespace}"`, err);
      }

      try {
        await this.coreApi.createNamespacedPod({ namespace, body: uploaderPod });
        podCreated = true;
      } catch (err) {
        throw wrapClusterError(
          `Failed to create archive uploader pod "${uploaderPodName}" in namespace "${namespace}"`,
          err,
        );
      }

      await this.waitForUploaderPodRunning(uploaderPodName, namespace, startupTimeoutMs, pollIntervalMs);

      await this.streamArchiveIntoPod(namespace, uploaderPodName, filename, archiveBuffer);

      succeeded = true;
      return createdPvc;
    } finally {
      if (podCreated) {
        await this.deletePod(uploaderPodName, namespace).catch((err) => {
          logger.debug(`Failed to clean up uploader pod "${uploaderPodName}": ${extractApiErrorMessage(err)}`);
        });
      }
      if (!succeeded && pvcCreated) {
        await this.deletePVC(name, namespace).catch((err) => {
          logger.debug(`Failed to clean up orphan PVC "${name}": ${extractApiErrorMessage(err)}`);
        });
      }
    }
  }

  private async waitForUploaderPodRunning(
    podName: string,
    namespace: string,
    timeoutMs: number,
    pollIntervalMs: number,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() <= deadline) {
      const pod = await this.getPod(podName, namespace);
      if (!pod) {
        throw new ClusterError(`Archive uploader pod "${podName}" disappeared in namespace "${namespace}".`);
      }

      const phase = pod.status?.phase;
      if (phase === 'Running') {
        return;
      }

      if (phase === 'Failed' || phase === 'Succeeded') {
        throw new ClusterError(
          `Archive uploader pod "${podName}" terminated unexpectedly with phase "${phase}".`,
        );
      }

      // Fast detection of image pull / container start errors
      for (const cs of pod.status?.containerStatuses ?? []) {
        const waiting = cs.state?.waiting;
        if (waiting?.reason && FATAL_WAITING_REASONS.has(waiting.reason)) {
          throw new ClusterError(
            `Archive uploader pod "${podName}" failed (${waiting.reason}): ${waiting.message ?? 'container cannot start'}`,
            {
              hint: 'Check script.pvc.uploaderImage and runner.imagePullSecrets in k6ctl.yaml.',
              details: { reason: waiting.reason, podName },
            },
          );
        }
      }

      // Fast detection of scheduling failure
      for (const cond of pod.status?.conditions ?? []) {
        if (cond.type === 'PodScheduled' && cond.status === 'False' && cond.reason === 'Unschedulable') {
          throw new ClusterError(
            `Archive uploader pod "${podName}" FailedScheduling: ${cond.message ?? 'pod is unschedulable'}`,
            {
              hint: 'Check nodeSelector, tolerations, affinity, and PVC storageClass/accessMode.',
              details: { reason: 'FailedScheduling', podName },
            },
          );
        }
      }

      if (Date.now() + pollIntervalMs > deadline) {
        break;
      }
      await sleep(pollIntervalMs);
    }

    throw new TimeoutError(
      `Archive uploader pod "${podName}" did not reach Running state within ${Math.round(timeoutMs / 1000)}s.`,
      {
        hint: `Inspect events with: kubectl describe pod ${podName} -n ${namespace}`,
      },
    );
  }

  private async streamArchiveIntoPod(
    namespace: string,
    podName: string,
    filename: string,
    archiveBuffer: Buffer,
  ): Promise<void> {
    const targetPath = `/test/${filename}`;
    const stdin = Readable.from([archiveBuffer]);
    const stderrStream = new PassThrough();
    const stderrChunks: Buffer[] = [];
    stderrStream.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown): void => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      this.exec
        .exec(
          namespace,
          podName,
          'uploader',
          ['sh', '-c', 'cat > "$1"', 'sh', targetPath],
          null,
          stderrStream,
          stdin,
          false,
          (status: k8s.V1Status) => {
            if (status.status === 'Success') {
              finish();
            } else {
              const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
              const detail = status.message || stderrText || JSON.stringify(status);
              finish(
                new ClusterError(
                  `Failed to upload archive "${filename}" into pod "${podName}": ${detail}`,
                ),
              );
            }
          },
        )
        .catch((err) => {
          finish(wrapClusterError(`Failed to exec into uploader pod "${podName}"`, err));
        });
    });
  }

  async deletePVC(name: string, namespace: string): Promise<boolean> {
    try {
      await this.coreApi.deleteNamespacedPersistentVolumeClaim({ name, namespace });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      throw wrapClusterError(`Failed to delete PVC "${name}" in namespace "${namespace}"`, err);
    }
  }

  async patchOwnerReference(
    kind: 'ConfigMap' | 'PersistentVolumeClaim' | 'Secret',
    name: string,
    namespace: string,
    owner: OwnerReferenceInput,
  ): Promise<void> {
    const body = {
      metadata: {
        ownerReferences: [
          {
            apiVersion: owner.apiVersion,
            kind: owner.kind,
            name: owner.name,
            uid: owner.uid,
            controller: true,
            blockOwnerDeletion: true,
          },
        ],
      },
    };
    const opts = k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch);

    try {
      if (kind === 'ConfigMap') {
        await this.coreApi.patchNamespacedConfigMap({ name, namespace, body }, opts);
      } else if (kind === 'PersistentVolumeClaim') {
        await this.coreApi.patchNamespacedPersistentVolumeClaim({ name, namespace, body }, opts);
      } else {
        await this.coreApi.patchNamespacedSecret({ name, namespace, body }, opts);
      }
    } catch (err) {
      throw wrapClusterError(
        `Failed to patch ownerReference on ${kind} "${name}" in namespace "${namespace}"`,
        err,
      );
    }
  }

  async removeOwnerReferences(
    kind: 'ConfigMap' | 'PersistentVolumeClaim',
    name: string,
    namespace: string,
  ): Promise<void> {
    const body = {
      metadata: {
        ownerReferences: null,
      },
    };
    const opts = k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch);

    try {
      if (kind === 'ConfigMap') {
        await this.coreApi.patchNamespacedConfigMap({ name, namespace, body }, opts);
      } else {
        await this.coreApi.patchNamespacedPersistentVolumeClaim({ name, namespace, body }, opts);
      }
    } catch (err) {
      if (isNotFoundError(err)) {
        return;
      }
      throw wrapClusterError(
        `Failed to remove ownerReferences on ${kind} "${name}" in namespace "${namespace}"`,
        err,
      );
    }
  }

  async listManagedResources(namespace: string): Promise<ManagedResources> {
    const labelSelector = `${LABEL_MANAGED_BY}=${MANAGED_BY_VALUE}`;
    try {
      const [testRuns, cmList, pvcList, secretList, podList] = await Promise.all([
        this.listTestRuns(namespace, labelSelector),
        this.coreApi.listNamespacedConfigMap({ namespace, labelSelector }),
        this.coreApi.listNamespacedPersistentVolumeClaim({ namespace, labelSelector }),
        this.coreApi.listNamespacedSecret({ namespace, labelSelector }),
        this.coreApi.listNamespacedPod({ namespace, labelSelector }),
      ]);

      return {
        testRuns,
        configMaps: cmList.items ?? [],
        pvcs: pvcList.items ?? [],
        secrets: secretList.items ?? [],
        pods: podList.items ?? [],
      };
    } catch (err) {
      throw wrapClusterError(`Failed to list k6ctl-managed resources in namespace "${namespace}"`, err);
    }
  }

  // --- Nodes / Quotas / LimitRanges / Metrics ---

  async listNodes(): Promise<k8s.V1Node[]> {
    try {
      const res = await this.coreApi.listNode();
      return res.items ?? [];
    } catch (err) {
      throw wrapClusterError('Failed to list cluster nodes', err);
    }
  }

  async listResourceQuotas(namespace: string): Promise<k8s.V1ResourceQuota[]> {
    try {
      const res = await this.coreApi.listNamespacedResourceQuota({ namespace });
      return res.items ?? [];
    } catch (err) {
      throw wrapClusterError(`Failed to list ResourceQuotas in namespace "${namespace}"`, err);
    }
  }

  async listLimitRanges(namespace: string): Promise<k8s.V1LimitRange[]> {
    try {
      const res = await this.coreApi.listNamespacedLimitRange({ namespace });
      return res.items ?? [];
    } catch (err) {
      throw wrapClusterError(`Failed to list LimitRanges in namespace "${namespace}"`, err);
    }
  }

  async getPodMetrics(namespace: string, podNames?: Set<string>): Promise<PodMetricSample[]> {
    try {
      const list = await this.metrics.getPodMetrics(namespace);
      const samples: PodMetricSample[] = [];

      for (const item of list.items ?? []) {
        const podName = item.metadata?.name;
        if (!podName) continue;
        if (podNames && !podNames.has(podName)) continue;

        let cpuMillis = 0;
        let memoryBytes = 0;
        for (const container of item.containers ?? []) {
          if (container.usage?.cpu) {
            cpuMillis += parseK8sCpuToMillis(container.usage.cpu);
          }
          if (container.usage?.memory) {
            memoryBytes += parseK8sMemoryToBytes(container.usage.memory);
          }
        }

        samples.push({
          podName,
          namespace: item.metadata?.namespace ?? namespace,
          timestamp: item.timestamp ?? new Date().toISOString(),
          window: item.window,
          cpuMillis,
          memoryBytes,
        });
      }

      return samples;
    } catch (err) {
      throw wrapClusterError(`Failed to fetch pod metrics in namespace "${namespace}"`, err);
    }
  }
}
