import { z } from 'zod';
import { parseDurationToSeconds, parseK8sMemoryToBytes } from '../units';

export const DEFAULT_PROMETHEUS_TREND_STATS = ['avg', 'p(95)', 'p(99)', 'min', 'max'];

const QuantitySchema = z.union([z.string().min(1), z.number().nonnegative()]);

const DurationSchema = z.union([z.string().min(1), z.number().nonnegative()]).refine(
  (val) => {
    try {
      parseDurationToSeconds(val);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'Invalid duration format (expected e.g. "30s", "1m30s", "500ms", or seconds)' },
);

const MemoryQuantitySchema = z.union([z.string().min(1), z.number().nonnegative()]).refine(
  (val) => {
    try {
      parseK8sMemoryToBytes(val);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'Invalid Kubernetes memory quantity (expected e.g. "5Mi", "128Mi", "2Gi")' },
);

export const ResourceMapSchema = z
  .object({
    cpu: QuantitySchema.optional(),
    memory: QuantitySchema.optional(),
  })
  .catchall(QuantitySchema);

export const ResourcesConfigSchema = z.object({
  requests: ResourceMapSchema.optional(),
  limits: ResourceMapSchema.optional(),
});

export const PodMetadataSchema = z.object({
  labels: z.record(z.string(), z.string()).default({}),
  annotations: z.record(z.string(), z.string()).default({}),
});

const ImagePullSecretSchema = z.union([
  z.string().min(1),
  z.object({ name: z.string().min(1) }),
]);

const ImagePullPolicySchema = z.enum(['Always', 'IfNotPresent', 'Never']);

export const RunnerConfigSchema = z.object({
  image: z.string().min(1).default('grafana/k6:latest'),
  imagePullPolicy: ImagePullPolicySchema.default('IfNotPresent'),
  metadata: PodMetadataSchema.prefault({}),
  resources: ResourcesConfigSchema.optional(),
  nodeSelector: z.record(z.string(), z.string()).default({}),
  tolerations: z.array(z.record(z.string(), z.unknown())).default([]),
  affinity: z.record(z.string(), z.unknown()).default({}),
  topologySpreadConstraints: z.array(z.record(z.string(), z.unknown())).default([]),
  priorityClassName: z.string().default(''),
  serviceAccountName: z.string().default(''),
  imagePullSecrets: z.array(ImagePullSecretSchema).default([]),
  envFrom: z.array(z.record(z.string(), z.unknown())).default([]),
  volumes: z.array(z.record(z.string(), z.unknown())).default([]),
  volumeMounts: z.array(z.record(z.string(), z.unknown())).default([]),
  // Empty by default (no hardcoded sysctls; PSA restricted compatible — fix B15)
  securityContext: z.record(z.string(), z.unknown()).default({}),
  containerSecurityContext: z.record(z.string(), z.unknown()).default({}),
});

export const PodOverrideSchema = z.object({
  image: z.string().min(1).optional(),
  imagePullPolicy: ImagePullPolicySchema.optional(),
  metadata: PodMetadataSchema.optional(),
  resources: ResourcesConfigSchema.optional(),
  nodeSelector: z.record(z.string(), z.string()).optional(),
  tolerations: z.array(z.record(z.string(), z.unknown())).optional(),
  affinity: z.record(z.string(), z.unknown()).optional(),
  topologySpreadConstraints: z.array(z.record(z.string(), z.unknown())).optional(),
  priorityClassName: z.string().optional(),
  serviceAccountName: z.string().optional(),
  imagePullSecrets: z.array(ImagePullSecretSchema).optional(),
  envFrom: z.array(z.record(z.string(), z.unknown())).optional(),
  volumes: z.array(z.record(z.string(), z.unknown())).optional(),
  volumeMounts: z.array(z.record(z.string(), z.unknown())).optional(),
  securityContext: z.record(z.string(), z.unknown()).optional(),
  containerSecurityContext: z.record(z.string(), z.unknown()).optional(),
});

export const OperatorConfigSchema = z.object({
  argsMode: z.enum(['auto', 'args', 'arguments']).default('auto'),
  disableInitializer: z.boolean().default(false),
});

export const K6ConfigSchema = z.object({
  binary: z.string().min(1).default('k6'),
  summaryMode: z.enum(['full', 'compact', 'disabled']).default('full'),
  args: z.array(z.string()).default([]),
  quiet: z.boolean().default(true),
  separate: z.boolean().default(false),
});

export const SecretRefSchema = z.object({
  secretRef: z.object({
    name: z.string().min(1),
    key: z.string().min(1),
  }),
});

export const ConfigMapRefSchema = z.object({
  configMapRef: z.object({
    name: z.string().min(1),
    key: z.string().min(1),
  }),
});

export const EnvValueSchema = z.union([z.string(), SecretRefSchema, ConfigMapRefSchema]);

export const ScriptPvcConfigSchema = z.object({
  storageClass: z.string().default(''),
  accessMode: z
    .enum(['ReadWriteOnce', 'ReadOnlyMany', 'ReadWriteMany', 'ReadWriteOncePod'])
    .default('ReadWriteOnce'),
  readOnly: z.boolean().default(true),
  uploaderImage: z.string().min(1).default('busybox:1.36'),
  existingClaim: z.string().default(''),
});

export const ScriptConfigSchema = z.object({
  storage: z.enum(['auto', 'configmap', 'pvc', 'existing-pvc', 'local']).default('auto'),
  pvc: ScriptPvcConfigSchema.prefault({}),
  dir: z.string().min(1).optional(),
  include: z.array(z.string().min(1)).default([]),
  exclude: z.array(z.string().min(1)).default([]),
  buildCommand: z.string().min(1).optional(),
  buildWorkingDir: z.string().min(1).optional(),
  buildTimeout: DurationSchema.default('120s'),
});

export const AutoConfigSchema = z.object({
  iterationDuration: DurationSchema.default('30s'),
  safetyFactor: z.number().positive().default(1.2),
  tolerance: z.number().min(1).default(3),
  memoryPerVU: MemoryQuantitySchema.default('5Mi'),
  podBaseMemory: MemoryQuantitySchema.default('128Mi'),
  maxVUsPerPod: z.number().int().positive().default(500),
  cpuTarget: z.number().gt(0).lte(1).default(0.8),
  sizeResources: z.boolean().default(false),
  qos: z.enum(['burstable', 'guaranteed']).default('burstable'),
  capacityCheck: z.enum(['auto', 'strict', 'warn', 'off']).default('auto'),
  ignoreWarnings: z.array(z.string()).default([]),
  confirm: z.boolean().default(true),
  historyMaxAgeDays: z.number().positive().default(14),
});

export const ClusterConfigSchema = z.object({
  autoscaling: z.boolean().default(false),
});

export const HookDefSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  workingDir: z.string().optional(),
  timeout: DurationSchema.default('60s'),
  continueOnError: z.boolean().default(false),
});

export const HooksConfigSchema = z.object({
  preRun: z.array(HookDefSchema).default([]),
  postRun: z.array(HookDefSchema).default([]),
});

export const PrometheusOutputSchema = z.object({
  serverUrl: z.string().min(1),
  trendStats: z.array(z.string()).default(DEFAULT_PROMETHEUS_TREND_STATS),
});

export const OutputConfigSchema = z.object({
  prometheus: PrometheusOutputSchema.optional(),
  dashboardUrlTemplate: z.string().default(''),
});

export const CleanupPolicySchema = z.enum(['on-success', 'always', 'never']);
export const ParallelismSchema = z.number().int().positive();

export const K6ctlConfigSchema = z
  .object({
    $schema: z.string().optional(),
    namespace: z.string().min(1).default('default'),
    context: z.string().optional(),
    parallelism: ParallelismSchema.optional(),
    cleanupPolicy: CleanupPolicySchema.default('on-success'),
    envAsSecret: z.boolean().default(false),
    runner: RunnerConfigSchema.prefault({}),
    initializer: PodOverrideSchema.prefault({}),
    starter: PodOverrideSchema.prefault({}),
    operator: OperatorConfigSchema.prefault({}),
    k6: K6ConfigSchema.prefault({}),
    env: z.record(z.string(), EnvValueSchema).default({}),
    script: ScriptConfigSchema.prefault({}),
    auto: AutoConfigSchema.prefault({}),
    cluster: ClusterConfigSchema.prefault({}),
    hooks: HooksConfigSchema.prefault({}),
    output: OutputConfigSchema.prefault({}),
    patch: z.record(z.string(), z.unknown()).default({}),
    profiles: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  })
  .strict();

export type K6ctlConfig = z.infer<typeof K6ctlConfigSchema>;
export type K6ctlConfigInput = z.input<typeof K6ctlConfigSchema>;
export type AutoConfig = z.infer<typeof AutoConfigSchema>;
export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;
export type PodOverrideConfig = z.infer<typeof PodOverrideSchema>;
export type HookDef = z.infer<typeof HookDefSchema>;
export type EnvConfigValue = z.infer<typeof EnvValueSchema>;
export type CleanupPolicy = z.infer<typeof CleanupPolicySchema>;

export function generateK6ctlJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(K6ctlConfigSchema, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;

  return {
    title: 'k6ctl v2 Configuration',
    description: 'Configuration schema for k6ctl.yaml (v2.1.0)',
    ...schema,
  };
}
