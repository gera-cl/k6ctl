import type {
  AggregatedRunMetrics,
  K6ExecutorType,
  K6InspectResult,
  K6ScenarioConfig,
} from '../script/types';

export type DurationSource = 'explicit' | 'calibrated' | 'learned' | 'estimated';

export interface DurationMeasurement {
  avgSec: number;
  p50Sec: number;
  p95Sec: number;
  p99Sec?: number;
  maxSec?: number;
  samples?: number;
  source: DurationSource;
  measuredAt?: string;
  cpuCoresPerIterPerSec?: number;
  memoryBytesPerVU?: number;
}

export interface ScenarioWindow {
  name: string;
  startSec: number;
  activeEndSec: number;
  endSec: number;
}

export interface TimelineResult {
  peakMaxVUs: number;
  peakPreAllocatedVUs: number;
  totalDurationSec: number;
  recommendedWaitTimeoutSec: number;
  windows: ScenarioWindow[];
}

export interface ScenarioPlan {
  name: string;
  executor: K6ExecutorType;
  isArrivalRate: boolean;
  modified: boolean;
  peakTps: number | null;
  durationMeasurement: DurationMeasurement | null;
  rawPreAllocatedVUs: number;
  rawMaxVUs: number;
  preAllocatedVUs: number;
  maxVUs: number;
  window: ScenarioWindow;
}

export interface PodResourceSizing {
  qos: 'burstable' | 'guaranteed';
  requests: {
    cpu?: string;
    memory: string;
  };
  limits: {
    cpu?: string;
    memory: string;
  };
  memoryPerVUBytes: number;
  memoryPerVUSource: 'calibrated' | 'learned' | 'config';
  cpuSource: 'calibrated' | 'learned' | 'config' | 'unset';
  memoryLimitToRequestRatio: number;
}

export type ScriptWarningCode =
  | 'DISCARD_RESPONSE_BODIES_DISABLED'
  | 'HIGH_CARDINALITY_URL_TAG'
  | 'ABSOLUTE_THRESHOLD_DISTRIBUTED'
  | 'SETUP_TEARDOWN_DISTRIBUTED'
  | 'ABORT_ON_FAIL_DISTRIBUTED'
  | 'OPEN_WITHOUT_SHARED_ARRAY'
  | 'NO_CONNECTION_REUSE_HIGH_TPS'
  | 'ARRIVAL_RATE_ZERO_PREALLOCATED_VUS'
  | 'ARRIVAL_RATE_LOW_MAX_VUS'
  | 'HIGH_MEMORY_LIMIT_REQUEST_RATIO'
  | 'CPU_LIMIT_BELOW_REQUEST'
  | 'CPU_THROTTLING_RISK'
  | 'LOW_CALIBRATION_SAMPLES';

export interface ScriptWarning {
  code: ScriptWarningCode;
  severity: 'info' | 'warning';
  message: string;
  suggestion?: string;
  scenario?: string;
}

export interface SmartPlan {
  smartEnabled: boolean;
  source: DurationSource;
  tolerance: number;
  safetyFactor: number;
  qos: 'burstable' | 'guaranteed';
  scenarios: ScenarioPlan[];
  modifiedScenarios: Record<string, K6ScenarioConfig>;
  peakConcurrentMaxVUs: number;
  peakConcurrentPreAllocatedVUs: number;
  parallelism: number;
  parallelismSource: 'auto' | 'fixed';
  vusPerPod: number;
  podResources: PodResourceSizing | null;
  timeline: TimelineResult;
  warnings: ScriptWarning[];
}

export interface HistoryKey {
  codeHash: string;
  context: string;
  namespace: string;
  profileKey: string;
}

export interface HistoryScenarioStats {
  avgSec: number;
  p50Sec: number;
  p95Sec: number;
  p99Sec?: number;
  maxSec?: number;
  samples: number;
  rate?: number;
  dropped?: number;
}

export interface HistoryPodMetrics {
  peakCpuCores?: number;
  peakMemoryBytes?: number;
  memoryBytesPerVU?: number;
  cpuCoresPerIterPerSec?: number;
}

export interface HistoryCalibrationEntry {
  recordedAt: string;
  durationSec: number;
  scenarios: Record<string, HistoryScenarioStats>;
  podMetrics?: HistoryPodMetrics;
}

export interface HistoryRunEntry {
  runName?: string;
  recordedAt: string;
  optionsHash?: string;
  parallelism: number;
  exitCode: number;
  scenarios: Record<string, HistoryScenarioStats>;
  podMetrics?: HistoryPodMetrics;
}

export interface HistoryRecord {
  version: 1;
  id: string;
  key: HistoryKey;
  scriptName?: string;
  createdAt: string;
  updatedAt: string;
  calibration?: HistoryCalibrationEntry;
  runs: HistoryRunEntry[];
}

export interface PodMetricSample {
  podName: string;
  peakCpuCores?: number;
  cpuLimitCores?: number;
  cpuRequestCores?: number;
  peakMemoryBytes?: number;
  memoryLimitBytes?: number;
  memoryRequestBytes?: number;
}

export type RunDiagnosisCategory =
  | 'healthy'
  | 'sut_degradation'
  | 'generator_bottleneck'
  | 'insufficient_vus';

export interface RunDiagnosis {
  category: RunDiagnosisCategory;
  reliable: boolean;
  summary: string;
  reasons: string[];
}

export interface ScenarioEfficiency {
  name: string;
  plannedMaxVUs: number;
  plannedPreAllocatedVUs: number;
  estimatedVUs: number;
  utilizationPct: number;
  iterations: number;
  dropped: number;
  status: 'underutilized' | 'optimal' | 'near_ceiling' | 'saturated';
  recommendedMaxVUs?: number;
  recommendedTolerance?: number;
}

export interface EfficiencyPodSummary {
  peakCpuPct?: number;
  peakMemoryPct?: number;
  assessment: 'oversized' | 'balanced' | 'constrained';
}

export interface EfficiencyReport {
  globalPeakVUs: number;
  globalPlannedMaxVUs: number;
  globalUtilizationPct: number;
  scenarios: ScenarioEfficiency[];
  pods: EfficiencyPodSummary | null;
  diagnosis: RunDiagnosis;
  recommendations: string[];
}

export interface SmartWarningContext {
  inspect: K6InspectResult;
  scenarios: Record<string, K6ScenarioConfig>;
  parallelism: number;
  smartEnabled: boolean;
  hasSetup?: boolean;
  hasTeardown?: boolean;
  usesOpenWithoutSharedArray?: boolean;
  hasExternalOutput?: boolean;
  podResources?: PodResourceSizing | null;
  runnerResources?: {
    requests?: { cpu?: string | number; memory?: string | number };
    limits?: { cpu?: string | number; memory?: string | number };
  };
  vusPerPod?: number;
  ignoreWarnings?: string[];
  highTpsThreshold?: number;
}

export interface BuildEfficiencyReportInput {
  plan: SmartPlan;
  aggregated: AggregatedRunMetrics;
  podMetrics?: PodMetricSample[];
  baseline?: Record<string, DurationMeasurement>;
  oomPods?: string[];
}
