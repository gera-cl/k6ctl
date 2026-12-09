import type * as k8s from '@kubernetes/client-node';
import { ValidationError } from '../errors';
import { deepMergeConfig } from '../config/merge';
import type { ResolvedEnv } from '../config/env';
import type { K6ctlConfig, PodOverrideConfig, RunnerConfig } from '../config/schema';
import { REDACTED_VALUE, redactObject } from '../../ui/logger';
import {
  K6_API_VERSION,
  K6_KIND,
  buildK6ctlAnnotations,
  buildK6ctlLabels,
  escapeK6Argument,
  type ClusterCapabilities,
  type TestRunInitializerSpec,
  type TestRunPodSpec,
  type TestRunResource,
  type TestRunScriptSpec,
} from './types';

// ~700 KB archive threshold leaving ~33% Base64 margin against etcd's 1 MiB limit (§11)
export const CONFIGMAP_MAX_ARCHIVE_BYTES = 700 * 1024;

export type ConfiguredStorageStrategy = 'auto' | 'configmap' | 'pvc' | 'existing-pvc' | 'local';
export type ResolvedStorageStrategy = 'configmap' | 'pvc' | 'existing-pvc' | 'local';

const K6_PROMETHEUS_RW_SERVER_URL = 'K6_PROMETHEUS_RW_SERVER_URL';
const K6_PROMETHEUS_RW_TREND_STATS = 'K6_PROMETHEUS_RW_TREND_STATS';
const ARG_OUT_PROMETHEUS = 'experimental-prometheus-rw';

export interface BuildTestRunManifestInput {
  runName: string;
  namespace: string;
  config: K6ctlConfig;
  parallelism: number;
  storageStrategy?: ResolvedStorageStrategy;
  archiveSizeBytes?: number;
  archiveFilename?: string;
  configMapName?: string;
  pvcName?: string;
  secretName?: string;
  localFilePath?: string;
  scriptName?: string;
  scriptPath?: string;
  scriptHash?: string;
  optionsHash?: string;
  user?: string;
  profiles?: readonly string[];
  k6ctlVersion?: string;
  smartPlanSummary?: string | Record<string, unknown>;
  extraLabels?: Record<string, string>;
  resolvedEnv?: ResolvedEnv;
  tags?: Record<string, string>;
  extraArgs?: readonly string[];
  capabilities?: Partial<Pick<ClusterCapabilities, 'supportsSpecArgs' | 'supportsDisableInitializer'>>;
  wrapperActive?: boolean;
  isCalibration?: boolean;
  runnerResourcesOverride?: {
    requests?: Record<string, string | number>;
    limits?: Record<string, string | number>;
  };
  operatorCleanupPost?: boolean;
}

export interface BuildTestRunManifestResult {
  manifest: TestRunResource;
  storageStrategy: ResolvedStorageStrategy;
  secretManifest?: k8s.V1Secret;
  configMapName?: string;
  pvcName?: string;
  warnings: string[];
}

/**
 * Resolves the concrete script storage strategy from configuration and archive size (§11).
 */
export function resolveStorageStrategy(
  configured: ConfiguredStorageStrategy,
  archiveSizeBytes: number,
): ResolvedStorageStrategy {
  if (configured !== 'auto') {
    return configured;
  }
  return archiveSizeBytes <= CONFIGMAP_MAX_ARCHIVE_BYTES ? 'configmap' : 'pvc';
}

function normalizeImagePullSecrets(
  secrets?: ReadonlyArray<string | { name: string }>,
): Array<{ name: string }> | undefined {
  if (!secrets || secrets.length === 0) return undefined;
  return secrets.map((item) => (typeof item === 'string' ? { name: item } : { name: item.name }));
}

function hasSummaryModeArg(args: readonly string[]): boolean {
  return args.some((a) => a === '--summary-mode' || a.startsWith('--summary-mode='));
}

function stripDisabledSummaryModeArgs(args: readonly string[]): {
  args: string[];
  removed: boolean;
} {
  const out: string[] = [];
  let removed = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--summary-mode=disabled') {
      removed = true;
      continue;
    }
    if (arg === '--summary-mode' && args[i + 1] === 'disabled') {
      removed = true;
      i++; // skip value
      continue;
    }
    out.push(arg);
  }

  return { args: out, removed };
}

function hasOutTarget(args: readonly string[], matcher: (value: string) => boolean): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--out' || arg === '-o') && i + 1 < args.length) {
      if (matcher(args[i + 1])) return true;
    } else if (arg.startsWith('--out=')) {
      if (matcher(arg.slice('--out='.length))) return true;
    } else if (arg.startsWith('-o=')) {
      if (matcher(arg.slice('-o='.length))) return true;
    }
  }
  return false;
}

function hasTagKey(args: readonly string[], key: string): boolean {
  const prefix = `${key}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--tag' && i + 1 < args.length) {
      if (args[i + 1].startsWith(prefix)) return true;
    } else if (arg.startsWith('--tag=')) {
      if (arg.slice('--tag='.length).startsWith(prefix)) return true;
    }
  }
  return false;
}

function mapPodSpec(
  podCfg: RunnerConfig | PodOverrideConfig,
  propagatedLabels: Record<string, string>,
  overrides?: {
    resources?: {
      requests?: Record<string, string | number>;
      limits?: Record<string, string | number>;
    };
    env?: Array<Record<string, unknown>>;
    extraEnvFrom?: Array<Record<string, unknown>>;
  },
): TestRunPodSpec {
  const spec: TestRunPodSpec = {};

  if (podCfg.image) {
    spec.image = podCfg.image;
  }
  if (podCfg.imagePullPolicy) {
    spec.imagePullPolicy = podCfg.imagePullPolicy;
  }

  const mergedLabels: Record<string, string> = {
    ...(podCfg.metadata?.labels ?? {}),
    ...propagatedLabels,
  };
  const annotations = podCfg.metadata?.annotations ?? {};
  spec.metadata = {
    labels: mergedLabels,
    ...(Object.keys(annotations).length > 0 ? { annotations: { ...annotations } } : {}),
  };

  const resources = overrides?.resources ?? podCfg.resources;
  if (resources && (resources.requests || resources.limits)) {
    const mappedResources: {
      requests?: Record<string, string | number>;
      limits?: Record<string, string | number>;
    } = {};
    if (resources.requests && Object.keys(resources.requests).length > 0) {
      mappedResources.requests = { ...resources.requests };
    }
    if (resources.limits && Object.keys(resources.limits).length > 0) {
      mappedResources.limits = { ...resources.limits };
    }
    if (mappedResources.requests || mappedResources.limits) {
      spec.resources = mappedResources;
    }
  }

  if (overrides?.env && overrides.env.length > 0) {
    spec.env = overrides.env;
  }

  const envFrom: Array<Record<string, unknown>> = [
    ...(podCfg.envFrom ?? []),
    ...(overrides?.extraEnvFrom ?? []),
  ];
  if (envFrom.length > 0) {
    spec.envFrom = envFrom;
  }

  if (podCfg.nodeSelector && Object.keys(podCfg.nodeSelector).length > 0) {
    spec.nodeSelector = { ...podCfg.nodeSelector };
  }
  if (podCfg.tolerations && podCfg.tolerations.length > 0) {
    spec.tolerations = [...podCfg.tolerations];
  }
  if (podCfg.affinity && Object.keys(podCfg.affinity).length > 0) {
    spec.affinity = { ...podCfg.affinity };
  }
  if (podCfg.topologySpreadConstraints && podCfg.topologySpreadConstraints.length > 0) {
    spec.topologySpreadConstraints = [...podCfg.topologySpreadConstraints];
  }
  if (podCfg.priorityClassName && podCfg.priorityClassName.length > 0) {
    spec.priorityClassName = podCfg.priorityClassName;
  }
  if (podCfg.serviceAccountName && podCfg.serviceAccountName.length > 0) {
    spec.serviceAccountName = podCfg.serviceAccountName;
  }
  const pullSecrets = normalizeImagePullSecrets(podCfg.imagePullSecrets);
  if (pullSecrets) {
    spec.imagePullSecrets = pullSecrets;
  }
  if (podCfg.volumes && podCfg.volumes.length > 0) {
    spec.volumes = [...podCfg.volumes];
  }
  if (podCfg.volumeMounts && podCfg.volumeMounts.length > 0) {
    spec.volumeMounts = [...podCfg.volumeMounts];
  }
  // Security contexts are strictly opt-in (no default sysctls — fix B15)
  if (podCfg.securityContext && Object.keys(podCfg.securityContext).length > 0) {
    spec.securityContext = { ...podCfg.securityContext };
  }
  if (podCfg.containerSecurityContext && Object.keys(podCfg.containerSecurityContext).length > 0) {
    spec.containerSecurityContext = { ...podCfg.containerSecurityContext };
  }

  return spec;
}

/**
 * Unified TestRun manifest builder supporting all storage strategies (`configmap`, `pvc`,
 * `existing-pvc`, `local`) and argument modes (`args` vs `arguments`) (§6.3, §7.1, §10, §11, §13).
 */
export function buildTestRunManifest(input: BuildTestRunManifestInput): BuildTestRunManifestResult {
  const { runName, namespace, config, parallelism } = input;
  const warnings: string[] = [];

  // 1. Resolve script storage strategy
  const storageStrategy =
    input.storageStrategy ??
    resolveStorageStrategy(config.script.storage, input.archiveSizeBytes ?? 0);

  let configMapName: string | undefined;
  let pvcName: string | undefined;
  let scriptSpec: TestRunScriptSpec;

  if (storageStrategy === 'configmap') {
    configMapName = input.configMapName ?? `${runName}-script`;
    const file = input.archiveFilename ?? 'archive.tar';
    if (
      input.archiveSizeBytes !== undefined &&
      input.archiveSizeBytes > CONFIGMAP_MAX_ARCHIVE_BYTES
    ) {
      warnings.push(
        `Archive size (${Math.round(input.archiveSizeBytes / 1024)} KB) exceeds the recommended ConfigMap limit (${Math.round(
          CONFIGMAP_MAX_ARCHIVE_BYTES / 1024,
        )} KB). Consider using script.storage: auto or pvc.`,
      );
    }
    scriptSpec = {
      configMap: {
        name: configMapName,
        file,
      },
    };
  } else if (storageStrategy === 'pvc') {
    pvcName = input.pvcName ?? `${runName}-script`;
    const file = input.archiveFilename ?? 'archive.tar';
    if (config.script.pvc.accessMode === 'ReadWriteOnce' && parallelism > 1) {
      warnings.push(
        `PVC "${pvcName}" uses accessMode ReadWriteOnce with parallelism=${parallelism}. Pods scheduled on different nodes may fail to mount the volume; consider ReadWriteMany or ReadOnlyMany.`,
      );
    }
    scriptSpec = {
      volumeClaim: {
        name: pvcName,
        file,
        readOnly: config.script.pvc.readOnly,
      },
    };
  } else if (storageStrategy === 'existing-pvc') {
    pvcName = input.pvcName || config.script.pvc.existingClaim;
    if (!pvcName) {
      throw new ValidationError(
        'script.pvc.existingClaim is required when script.storage is "existing-pvc".',
        {
          hint: 'Set script.pvc.existingClaim in k6ctl.yaml to the name of an existing PVC.',
        },
      );
    }
    const file = input.archiveFilename ?? input.scriptName ?? 'archive.tar';
    scriptSpec = {
      volumeClaim: {
        name: pvcName,
        file,
        readOnly: config.script.pvc.readOnly,
      },
    };
  } else {
    const localFile = input.localFilePath ?? input.scriptPath;
    if (!localFile) {
      throw new ValidationError(
        'A local file path is required when script.storage is "local".',
        {
          hint: 'Pass the path inside the runner image as the script argument.',
        },
      );
    }
    scriptSpec = {
      localFile,
    };
  }

  // 2. Build propagated labels & annotations (§7.1)
  const k6ctlLabels = buildK6ctlLabels({
    runName,
    scriptName: input.scriptName,
    scriptHash: input.scriptHash,
    user: input.user,
    profiles: input.profiles,
  });

  const propagatedLabels: Record<string, string> = {
    ...(input.extraLabels ?? {}),
    ...k6ctlLabels,
  };

  const annotations = buildK6ctlAnnotations({
    scriptPath: input.scriptPath,
    optionsHash: input.optionsHash,
    version: input.k6ctlVersion,
    smartPlan: input.smartPlanSummary,
    cleanupPolicy: config.cleanupPolicy,
  });

  // 3. Build k6 arguments
  const isCalibration = Boolean(input.isCalibration);
  const wrapperActive = Boolean(input.wrapperActive);
  const hasPrometheus = Boolean(config.output.prometheus?.serverUrl) && !isCalibration;

  let finalArgs: string[] = [...config.k6.args];

  // Add Prometheus output when configured and not calibrating
  if (hasPrometheus && !hasOutTarget(finalArgs, (v) => v === ARG_OUT_PROMETHEUS)) {
    finalArgs.push('--out', ARG_OUT_PROMETHEUS);
  }

  // Add tags (testid + user --tag flags)
  const tags = input.tags ?? {};
  const hasExplicitTags = Object.keys(tags).length > 0;
  const userSuppliedTestId =
    Object.prototype.hasOwnProperty.call(tags, 'testid') ||
    hasTagKey(finalArgs, 'testid') ||
    hasTagKey(input.extraArgs ?? [], 'testid');

  if ((hasPrometheus || hasExplicitTags) && !userSuppliedTestId) {
    finalArgs.push('--tag', `testid=${runName}`);
  }

  for (const [k, v] of Object.entries(tags)) {
    finalArgs.push('--tag', `${k}=${v}`);
  }

  // Append passthrough extra args (`-- <k6 args>`)
  if (input.extraArgs && input.extraArgs.length > 0) {
    finalArgs.push(...input.extraArgs);
  }

  // Empirical rule (§9.8): when wrapper handleSummary is active, NEVER pass `--summary-mode=disabled`
  // because k6 skips handleSummary execution when summary-mode is disabled.
  if (wrapperActive) {
    const stripped = stripDisabledSummaryModeArgs(finalArgs);
    finalArgs = stripped.args;
    if (stripped.removed) {
      warnings.push(
        'Removed "--summary-mode=disabled" because the k6ctl handleSummary wrapper is active (standard summary text is already suppressed by the wrapper).',
      );
    }
    if (
      (config.k6.summaryMode === 'full' || config.k6.summaryMode === 'compact') &&
      !hasSummaryModeArg(finalArgs)
    ) {
      finalArgs.push(`--summary-mode=${config.k6.summaryMode}`);
    }
  } else if (!hasSummaryModeArg(finalArgs)) {
    finalArgs.push(`--summary-mode=${config.k6.summaryMode}`);
  }

  // Decide spec.args vs spec.arguments (§13)
  const useArgsArray =
    config.operator.argsMode === 'args' ||
    (config.operator.argsMode === 'auto' && Boolean(input.capabilities?.supportsSpecArgs));

  // 4. Build runner env & optional ephemeral Secret (§10)
  const envMap = new Map<string, Record<string, unknown>>();
  const extraEnvFrom: Array<Record<string, unknown>> = [];
  let secretManifest: k8s.V1Secret | undefined;

  const literals = input.resolvedEnv?.literals ?? {};
  const secretRefs = input.resolvedEnv?.secretRefs ?? {};
  const configMapRefs = input.resolvedEnv?.configMapRefs ?? {};

  if (config.envAsSecret && Object.keys(literals).length > 0) {
    const secretName = input.secretName ?? `${runName}-env`;
    secretManifest = {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      metadata: {
        name: secretName,
        namespace,
        labels: { ...propagatedLabels },
      },
      stringData: { ...literals },
    };
    extraEnvFrom.push({ secretRef: { name: secretName } });
  } else {
    for (const [key, value] of Object.entries(literals)) {
      envMap.set(key, { name: key, value });
    }
  }

  for (const [key, ref] of Object.entries(secretRefs)) {
    envMap.set(key, {
      name: key,
      valueFrom: {
        secretKeyRef: {
          name: ref.name,
          key: ref.key,
        },
      },
    });
  }

  for (const [key, ref] of Object.entries(configMapRefs)) {
    envMap.set(key, {
      name: key,
      valueFrom: {
        configMapKeyRef: {
          name: ref.name,
          key: ref.key,
        },
      },
    });
  }

  if (hasPrometheus && config.output.prometheus) {
    if (!envMap.has(K6_PROMETHEUS_RW_SERVER_URL)) {
      envMap.set(K6_PROMETHEUS_RW_SERVER_URL, {
        name: K6_PROMETHEUS_RW_SERVER_URL,
        value: config.output.prometheus.serverUrl,
      });
    }
    if (
      config.output.prometheus.trendStats.length > 0 &&
      !envMap.has(K6_PROMETHEUS_RW_TREND_STATS)
    ) {
      envMap.set(K6_PROMETHEUS_RW_TREND_STATS, {
        name: K6_PROMETHEUS_RW_TREND_STATS,
        value: config.output.prometheus.trendStats.join(','),
      });
    }
  }

  const runnerEnv = Array.from(envMap.values());

  // 5. Map pod specs (runner, initializer, starter)
  const runnerSpec = mapPodSpec(config.runner, propagatedLabels, {
    resources: input.runnerResourcesOverride,
    env: runnerEnv.length > 0 ? runnerEnv : undefined,
    extraEnvFrom,
  });

  const initializerSpec: TestRunInitializerSpec = mapPodSpec(config.initializer, propagatedLabels);
  const starterSpec = mapPodSpec(config.starter, propagatedLabels);

  const hasCloudOut = hasOutTarget(
    finalArgs,
    (v) => v === 'cloud' || v.startsWith('cloud=') || v === 'grafana-cloud',
  );

  if (config.operator.disableInitializer) {
    if (hasCloudOut) {
      warnings.push(
        'operator.disableInitializer was ignored because "--out cloud" requires the initializer pod.',
      );
    } else if (input.capabilities?.supportsDisableInitializer) {
      initializerSpec.disabled = true;
    } else {
      warnings.push(
        'operator.disableInitializer was ignored because the cluster TestRun CRD does not support spec.initializer.disabled.',
      );
    }
  }

  // 6. Assemble TestRun manifest
  let manifest: TestRunResource = {
    apiVersion: K6_API_VERSION,
    kind: K6_KIND,
    metadata: {
      name: runName,
      namespace,
      labels: { ...propagatedLabels },
      ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
    },
    spec: {
      parallelism,
      script: scriptSpec,
      ...(finalArgs.length > 0
        ? useArgsArray
          ? { args: finalArgs }
          : { arguments: finalArgs.map(escapeK6Argument).join(' ') }
        : {}),
      quiet: String(config.k6.quiet),
      ...(config.k6.separate ? { separate: true } : {}),
      ...(input.operatorCleanupPost ? { cleanup: 'post' } : {}),
      runner: runnerSpec,
      initializer: initializerSpec,
      starter: starterSpec,
    },
  };

  // 7. Apply raw merge-patch escape hatch (§6.3)
  if (config.patch && Object.keys(config.patch).length > 0) {
    manifest = deepMergeConfig(
      manifest as Record<string, unknown>,
      config.patch,
    ) as TestRunResource;
  }

  return {
    manifest,
    storageStrategy,
    ...(secretManifest ? { secretManifest } : {}),
    ...(configMapName ? { configMapName } : {}),
    ...(pvcName ? { pvcName } : {}),
    warnings,
  };
}

function redactSecretManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  if (manifest.kind !== 'Secret') {
    return manifest;
  }
  const clone: Record<string, unknown> = { ...manifest };
  for (const field of ['stringData', 'data'] as const) {
    const map = clone[field];
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      const redactedMap: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        redactedMap[k] = typeof v === 'string' && v.length > 0 ? REDACTED_VALUE : v;
      }
      clone[field] = redactedMap;
    }
  }
  return clone;
}

/**
 * Deep-clones manifests and redacts sensitive variable values and Kubernetes Secret payloads (§10).
 */
export function redactManifests<T extends Record<string, unknown>>(
  manifests: readonly T[],
  sensitiveValues: readonly string[] = [],
): T[] {
  return manifests.map((manifest) => {
    const redacted = redactObject(manifest, sensitiveValues) as Record<string, unknown>;
    return redactSecretManifest(redacted) as T;
  });
}
