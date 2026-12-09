import type * as k8s from '@kubernetes/client-node';
import { sanitizeK8sLabel } from '../units';

// k6-operator TestRun CRD constants
export const K6_GROUP = 'k6.io';
export const K6_VERSION = 'v1alpha1';
export const K6_API_VERSION = `${K6_GROUP}/${K6_VERSION}`;
export const K6_PLURAL = 'testruns';
export const K6_KIND = 'TestRun';
export const K6_CRD_NAME = 'testruns.k6.io';

// Standard & k6ctl label constants (§7.1)
export const LABEL_MANAGED_BY = 'app.kubernetes.io/managed-by';
export const MANAGED_BY_VALUE = 'k6ctl';
export const LABEL_RUN = 'k6ctl.io/run';
export const LABEL_SCRIPT = 'k6ctl.io/script';
export const LABEL_SCRIPT_HASH = 'k6ctl.io/script-hash';
export const LABEL_USER = 'k6ctl.io/user';
export const LABEL_PROFILE = 'k6ctl.io/profile';
export const LABEL_ROLE = 'k6ctl.io/role';

// k6ctl annotation constants (§7.1)
export const ANNOTATION_SCRIPT_PATH = 'k6ctl.io/script-path';
export const ANNOTATION_OPTIONS_HASH = 'k6ctl.io/options-hash';
export const ANNOTATION_VERSION = 'k6ctl.io/version';
export const ANNOTATION_SMART_PLAN = 'k6ctl.io/smart-plan';
export const ANNOTATION_STOPPED_BY = 'k6ctl.io/stopped-by';
export const ANNOTATION_CLEANUP_POLICY = 'k6ctl.io/cleanup-policy';

export type TestRunStage =
  | ''
  | 'initialization'
  | 'initialized'
  | 'created'
  | 'started'
  | 'stopped'
  | 'finished'
  | 'error';

export type PodRole = 'runner' | 'initializer' | 'starter' | 'stopper' | 'uploader' | 'other';

export interface TestRunPodSpec {
  image?: string;
  imagePullPolicy?: string;
  metadata?: {
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  resources?: {
    requests?: Record<string, string | number>;
    limits?: Record<string, string | number>;
  };
  env?: Array<Record<string, unknown>>;
  envFrom?: Array<Record<string, unknown>>;
  nodeSelector?: Record<string, string>;
  tolerations?: Array<Record<string, unknown>>;
  affinity?: Record<string, unknown>;
  topologySpreadConstraints?: Array<Record<string, unknown>>;
  priorityClassName?: string;
  serviceAccountName?: string;
  imagePullSecrets?: Array<{ name: string }>;
  volumes?: Array<Record<string, unknown>>;
  volumeMounts?: Array<Record<string, unknown>>;
  securityContext?: Record<string, unknown>;
  containerSecurityContext?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface TestRunInitializerSpec extends TestRunPodSpec {
  disabled?: boolean;
}

export interface TestRunScriptSpec {
  configMap?: {
    name: string;
    file: string;
  };
  volumeClaim?: {
    name: string;
    file: string;
    readOnly?: boolean;
  };
  localFile?: string;
}

export interface TestRunSpec {
  parallelism: number;
  script: TestRunScriptSpec;
  args?: string[];
  arguments?: string;
  quiet?: string;
  separate?: boolean;
  cleanup?: string;
  runner?: TestRunPodSpec;
  initializer?: TestRunInitializerSpec;
  starter?: TestRunPodSpec;
  [key: string]: unknown;
}

export interface TestRunStatus {
  stage?: TestRunStage | string;
  aggregation?: Record<string, unknown>;
  conditions?: Array<{
    type: string;
    status: string;
    reason?: string;
    message?: string;
    lastTransitionTime?: string;
  }>;
  [key: string]: unknown;
}

export interface TestRunResource {
  apiVersion: string;
  kind: typeof K6_KIND | string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    [key: string]: unknown;
  };
  spec: TestRunSpec;
  status?: TestRunStatus;
  [key: string]: unknown;
}

export interface ClusterCapabilities {
  canManageTestRuns: boolean;
  canManageConfigMaps: boolean;
  canManageSecrets: boolean;
  canManagePVCs: boolean;
  canManagePods: boolean;
  canDeleteJobs: boolean;
  canReadPodsLogs: boolean;
  canListNodes: boolean;
  canListAllPods: boolean;
  canReadResourceQuotas: boolean;
  canReadLimitRanges: boolean;
  canReadEvents: boolean;
  canProxyPods: boolean;
  canReadPodMetrics: boolean;
  canReadCRD: boolean;
  crdInstalled: boolean;
  supportsSpecArgs: boolean;
  supportsDisableInitializer: boolean;
  metricsServerAvailable: boolean;
}

export interface K6RestStatus {
  vus: number;
  vusMax: number;
  running: boolean;
  paused: boolean;
  stopped: boolean;
  tainted: boolean;
}

export interface PodMetricSample {
  podName: string;
  namespace: string;
  timestamp: string;
  window?: string;
  cpuMillis: number;
  memoryBytes: number;
}

export interface OwnerReferenceInput {
  apiVersion: string;
  kind: string;
  name: string;
  uid: string;
}

export interface K6ctlLabelParams {
  runName: string;
  scriptName?: string;
  scriptHash?: string;
  user?: string;
  profiles?: string | readonly string[];
  role?: PodRole;
}

export interface K6ctlAnnotationParams {
  scriptPath?: string;
  optionsHash?: string;
  version?: string;
  smartPlan?: string | Record<string, unknown>;
  stoppedBy?: string;
  cleanupPolicy?: string;
}

const INITIALIZER_NAME_RE = /(?:^|-)initializer(?:-[a-z0-9]+)?$/i;
const STARTER_NAME_RE = /(?:^|-)starter(?:-[a-z0-9]+)?$/i;
const STOPPER_NAME_RE = /(?:^|-)stopper(?:-[a-z0-9]+)?$/i;
const RUNNER_NAME_RE = /-\d+-[a-z0-9]+$/i;
const SAFE_K6_ARG_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Classifies a pod into its k6-operator / k6ctl role (unifies v1 getPodType/classifyPod — fix B13).
 */
export function classifyPodRole(pod: k8s.V1Pod): PodRole {
  const labels = pod.metadata?.labels ?? {};
  const name = pod.metadata?.name ?? '';
  const jobName = labels['job-name'] ?? '';

  if (labels[LABEL_ROLE] === 'uploader' || name.startsWith('archive-uploader-')) {
    return 'uploader';
  }

  if (labels.runner === 'true') {
    return 'runner';
  }

  if (INITIALIZER_NAME_RE.test(name) || jobName.endsWith('-initializer')) {
    return 'initializer';
  }

  if (STARTER_NAME_RE.test(name) || jobName.endsWith('-starter')) {
    return 'starter';
  }

  if (STOPPER_NAME_RE.test(name) || jobName.endsWith('-stopper')) {
    return 'stopper';
  }

  if (RUNNER_NAME_RE.test(name)) {
    return 'runner';
  }

  return 'other';
}

/**
 * Builds standard k6ctl Kubernetes labels with guaranteed sanitization (<= 63 chars).
 */
export function buildK6ctlLabels(params: K6ctlLabelParams): Record<string, string> {
  const labels: Record<string, string> = {
    [LABEL_MANAGED_BY]: MANAGED_BY_VALUE,
    [LABEL_RUN]: sanitizeK8sLabel(params.runName, 63),
  };

  if (params.scriptName) {
    labels[LABEL_SCRIPT] = sanitizeK8sLabel(params.scriptName, 63);
  }

  if (params.scriptHash) {
    labels[LABEL_SCRIPT_HASH] = sanitizeK8sLabel(params.scriptHash, 63);
  }

  if (params.user) {
    labels[LABEL_USER] = sanitizeK8sLabel(params.user, 63);
  }

  if (params.profiles !== undefined) {
    const rawProfile = Array.isArray(params.profiles)
      ? params.profiles.filter(Boolean).join('-')
      : String(params.profiles).trim();
    if (rawProfile.length > 0) {
      labels[LABEL_PROFILE] = sanitizeK8sLabel(rawProfile, 63);
    }
  }

  if (params.role) {
    labels[LABEL_ROLE] = sanitizeK8sLabel(params.role, 63);
  }

  return labels;
}

/**
 * Builds standard k6ctl Kubernetes annotations (no 63-char limit).
 */
export function buildK6ctlAnnotations(params: K6ctlAnnotationParams): Record<string, string> {
  const annotations: Record<string, string> = {};

  if (params.scriptPath) {
    annotations[ANNOTATION_SCRIPT_PATH] = params.scriptPath;
  }

  if (params.optionsHash) {
    annotations[ANNOTATION_OPTIONS_HASH] = params.optionsHash;
  }

  if (params.version) {
    annotations[ANNOTATION_VERSION] = params.version;
  }

  if (params.smartPlan !== undefined) {
    annotations[ANNOTATION_SMART_PLAN] =
      typeof params.smartPlan === 'string' ? params.smartPlan : JSON.stringify(params.smartPlan);
  }

  if (params.stoppedBy) {
    annotations[ANNOTATION_STOPPED_BY] = params.stoppedBy;
  }

  if (params.cleanupPolicy) {
    annotations[ANNOTATION_CLEANUP_POLICY] = params.cleanupPolicy;
  }

  return annotations;
}

/**
 * Escapes a single CLI argument for TestRun `spec.arguments` string fallback (fix B13).
 */
export function escapeK6Argument(arg: string): string {
  if (arg.length === 0) {
    return "''";
  }
  if (SAFE_K6_ARG_RE.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
