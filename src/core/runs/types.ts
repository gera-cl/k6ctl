import type * as k8s from '@kubernetes/client-node';
import type { PhaseTimer } from '../../ui/timing';
import type { ResolvedEnv } from '../config/env';
import type { LoadedConfig } from '../config/loader';
import type { CleanupPolicy } from '../config/schema';
import type {
  BuildTestRunManifestResult,
  ResolvedStorageStrategy,
} from '../k8s/manifestBuilder';
import type { K8sClient } from '../k8s/client';
import type {
  ClusterCapabilities,
  K6RestStatus,
  PodRole,
  TestRunResource,
  TestRunStage,
} from '../k8s/types';
import type {
  AggregatedRunMetrics,
  K6InspectResult,
  K6ScenarioConfig,
  LogDiagnostic,
  ScriptSourceSignals,
} from '../script/types';
import type { CapacityEvaluationResult } from '../smart/capacity';
import type { HistoryStore } from '../smart/history';
import type {
  EfficiencyReport,
  HistoryPodMetrics,
  HistoryRecord,
  HistoryScenarioStats,
  PodMetricSample as SmartPodMetricSample,
  SmartPlan,
} from '../smart/types';

export type RunOutcomeResult = 'passed' | 'failed' | 'stopped' | 'error' | 'timeout';

export interface RunSummaryInfo {
  name: string;
  namespace: string;
  stage: TestRunStage | string;
  parallelism: number;
  user: string;
  isMine: boolean;
  script?: string;
  scriptHash?: string;
  profile?: string;
  stoppedBy?: string;
  managedByK6ctl: boolean;
  createdAt?: string;
  ageSec?: number;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  testRun: TestRunResource;
}

export interface RunnerOutcome {
  podName: string;
  jobName?: string;
  exitCode: number;
  reason?: string;
  oomKilled: boolean;
  source: 'pod' | 'job' | 'unknown';
}

export interface WaitResult {
  runName: string;
  namespace: string;
  stage: TestRunStage | string;
  exitCode: number;
  result: RunOutcomeResult;
  durationSec: number;
  runners: RunnerOutcome[];
  expectedParallelism: number;
  aggregated?: AggregatedRunMetrics | null;
  efficiency?: EfficiencyReport | null;
  podMetrics?: SmartPodMetricSample[];
  logDiagnostics: LogDiagnostic[];
  dashboardUrl?: string;
  cleanedUp: boolean;
  cleanupPolicy: CleanupPolicy;
  detached?: boolean;
  failureReason?: string;
  savedToHistory?: boolean;
}

export interface StopResult {
  runName: string;
  namespace: string;
  mode: 'graceful' | 'force';
  stoppedRunners: string[];
  deletedJobs: string[];
  fallbackUsed: boolean;
  stoppedBy: string;
}

export interface PodStatusDetail {
  name: string;
  role: PodRole;
  phase: string;
  ready: boolean;
  restarts: number;
  exitCode?: number;
  reason?: string;
  nodeName?: string;
  cpuRequest?: string;
  cpuLimit?: string;
  memoryRequest?: string;
  memoryLimit?: string;
  createdAt?: string;
}

export interface RunEventSummary {
  type: string;
  reason: string;
  message: string;
  involvedObject: string;
  count: number;
  lastTimestamp?: string;
}

export interface ActiveVUsSnapshot {
  totalVUs: number;
  totalVUsMax: number;
  respondedRunners: number;
  totalRunners: number;
  byPod: Record<string, K6RestStatus>;
}

export interface StatusReport {
  run: TestRunResource;
  name: string;
  namespace: string;
  stage: TestRunStage | string;
  parallelism: number;
  user?: string;
  script?: string;
  profile?: string;
  stoppedBy?: string;
  createdAt?: string;
  ageSec?: number;
  pods: PodStatusDetail[];
  warningEvents: RunEventSummary[];
  activeVUs?: ActiveVUsSnapshot | null;
}

export interface PlanRenderData {
  runName: string;
  namespace: string;
  context: string;
  scriptPath: string;
  scriptName: string;
  codeHash: string;
  optionsHash: string;
  profileKey: string;
  profiles: string[];
  inspect: K6InspectResult;
  signals: ScriptSourceSignals;
  effectiveScenarios: Record<string, K6ScenarioConfig>;
  plan: SmartPlan;
  capabilities?: Partial<ClusterCapabilities>;
  capacity?: CapacityEvaluationResult | null;
  manifestResult: BuildTestRunManifestResult;
  resolvedEnv: ResolvedEnv;
  storageStrategy: ResolvedStorageStrategy;
  historySourceInfo?: {
    source: 'calibrated' | 'learned';
    recordedAt: string;
  } | null;
  scaleFactor?: number;
  maxDurationSec?: number;
  warnings: string[];
  needsWrapper: boolean;
  isLocalOrExistingStorage: boolean;
}

export interface DeployOptions {
  scriptArg?: string;
  dir?: string;
  cwd?: string;
  loadedConfig: LoadedConfig;
  client?: K8sClient;
  kc?: k8s.KubeConfig;
  capabilities?: Partial<ClusterCapabilities>;
  historyStore?: HistoryStore;
  runName?: string;
  envFile?: string;
  envFlags?: string[];
  envAtBuild?: boolean;
  envSecret?: boolean;
  parallelism?: number;
  smart?: boolean;
  scale?: number;
  maxDuration?: string | number;
  tolerance?: number;
  iterationDuration?: string;
  image?: string;
  extraLabels?: Record<string, string>;
  tags?: Record<string, string>;
  extraArgs?: string[];
  timeout?: string | number;
  startupTimeout?: string | number;
  cleanupPolicy?: CleanupPolicy;
  stopOnInterrupt?: boolean;
  wait?: boolean;
  follow?: boolean;
  dryRun?: boolean;
  skipHooks?: boolean;
  skipBuild?: boolean;
  yes?: boolean;
  k6ctlVersion?: string;
  evaluateCapacity?: boolean;
  degradeOfflineOnClusterError?: boolean;
  outputStream?: NodeJS.WritableStream;
  timer?: PhaseTimer;
}

export interface DeployRunResult {
  planData: PlanRenderData;
  createdRun?: TestRunResource;
  waitResult?: WaitResult;
  dryRun: boolean;
}

export interface CalibrateOptions {
  scriptArg?: string;
  dir?: string;
  cwd?: string;
  loadedConfig: LoadedConfig;
  client: K8sClient;
  kc?: k8s.KubeConfig;
  capabilities?: Partial<ClusterCapabilities>;
  historyStore?: HistoryStore;
  fraction?: number;
  rate?: number;
  duration?: string | number;
  envFile?: string;
  envFlags?: string[];
  envAtBuild?: boolean;
  envSecret?: boolean;
  image?: string;
  runName?: string;
  extraLabels?: Record<string, string>;
  tags?: Record<string, string>;
  timeout?: string | number;
  startupTimeout?: string | number;
  stopOnInterrupt?: boolean;
  skipBuild?: boolean;
  yes?: boolean;
  k6ctlVersion?: string;
  outputStream?: NodeJS.WritableStream;
  timer?: PhaseTimer;
}

export interface CalibrateResult {
  runName: string;
  namespace: string;
  codeHash: string;
  profileKey: string;
  durationSec: number;
  scenarios: Record<string, HistoryScenarioStats>;
  podMetrics?: HistoryPodMetrics;
  lowSampleScenarios: Array<{ name: string; samples: number }>;
  warnings: string[];
  historyRecord?: HistoryRecord;
  waitResult: WaitResult;
}
