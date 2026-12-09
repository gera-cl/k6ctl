export type K6ExecutorType =
  | 'constant-arrival-rate'
  | 'ramping-arrival-rate'
  | 'constant-vus'
  | 'ramping-vus'
  | 'per-vu-iterations'
  | 'shared-iterations'
  | 'externally-controlled';

export interface K6Stage {
  duration: string;
  target: number;
}

export interface K6ScenarioConfig {
  executor: K6ExecutorType;
  startTime?: string | null;
  gracefulStop?: string | null;
  gracefulRampDown?: string | null;
  exec?: string | null;
  env?: Record<string, string> | null;
  tags?: Record<string, string> | null;
  rate?: number | null;
  startRate?: number | null;
  timeUnit?: string | null;
  duration?: string | null;
  stages?: K6Stage[] | null;
  preAllocatedVUs?: number | null;
  maxVUs?: number | null;
  vus?: number | null;
  startVUs?: number | null;
  iterations?: number | null;
  maxDuration?: string | null;
}

export type K6ThresholdEntry =
  | string
  | {
      threshold: string;
      abortOnFail?: boolean;
      delayAbortEval?: string;
    };

export interface K6InspectResult {
  scenarios?: Record<string, K6ScenarioConfig> | null;
  thresholds?: Record<string, K6ThresholdEntry[]> | null;
  summaryTrendStats?: string[] | null;
  systemTags?: string[] | null;
  discardResponseBodies?: boolean | null;
  noConnectionReuse?: boolean | null;
  noVUConnectionReuse?: boolean | null;
  totalDuration?: string | null;
  maxVUs?: number | null;
  setupTimeout?: string | null;
  teardownTimeout?: string | null;
  vus?: number | null;
  duration?: string | null;
  stages?: K6Stage[] | null;
  iterations?: number | null;
  tags?: Record<string, string> | null;
}

export interface ArchiveInfo {
  archivePath: string;
  archiveFilename: string;
  archiveSize: number;
  scriptPath: string;
  scriptFilename: string;
  codeHash: string;
  optionsHash: string;
  hasSetup: boolean;
  hasTeardown: boolean;
  usesOpenWithoutSharedArray: boolean;
}

export interface ScriptSourceSignals {
  hasDefaultExport: boolean;
  exportedFunctions: string[];
  hasSetup: boolean;
  hasTeardown: boolean;
  hasHandleSummary: boolean;
  usesOpenWithoutSharedArray: boolean;
}

export interface K6GaugeSummary {
  min?: number;
  max?: number;
  value?: number;
}

export interface K6ScenarioIterSummary {
  avg: number;
  med: number;
  p95: number;
  p99: number;
  max: number;
}

export interface K6ScenarioRunnerSummary {
  iter: K6ScenarioIterSummary | null;
  iterations: number;
  rate: number;
  dropped: number;
}

export interface K6RunnerSummaryPayload {
  v: 1;
  vus: K6GaugeSummary | null;
  vus_max: K6GaugeSummary | null;
  scenarios: Record<string, K6ScenarioRunnerSummary>;
  thresholdsFailed?: string[];
}

export interface AggregatedScenarioMetrics {
  scenario: string;
  iterations: number;
  rate: number;
  dropped: number;
  iter: {
    avgMs: number;
    medMs: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
  } | null;
  estimatedVUs: number;
  runnerCount: number;
}

export interface AggregatedRunMetrics {
  runnerCount: number;
  pods: string[];
  peakVUs: number;
  totalVUsMax: number;
  totalIterations: number;
  totalDropped: number;
  scenarios: Record<string, AggregatedScenarioMetrics>;
  thresholdsFailedByPod: Record<string, string[]>;
  thresholdsFailed: string[];
  aggregationNotes: string[];
}

export type LogDiagnosticCode =
  | 'INSUFFICIENT_VUS'
  | 'TOO_MANY_OPEN_FILES'
  | 'EPHEMERAL_PORTS_EXHAUSTED'
  | 'OOM_OR_MEMORY'
  | 'SCRIPT_EXCEPTION';

export interface LogDiagnostic {
  code: LogDiagnosticCode;
  severity: 'warning' | 'error';
  message: string;
  suggestion: string;
  occurrences: number;
  sampleLine: string;
}
