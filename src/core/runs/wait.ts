import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type * as k8s from '@kubernetes/client-node';
import { ExitCode, pickWorstExitCode } from '../errors';
import type { CleanupPolicy, K6ctlConfig } from '../config/schema';
import {
  executeHooks,
  type HookDefinition,
  type HookExecutionContext,
} from '../hooks/runner';
import type { K8sClient } from '../k8s/client';
import { getRunnerStatus } from '../k8s/proxy';
import {
  ANNOTATION_STOPPED_BY,
  K6_GROUP,
  K6_PLURAL,
  K6_VERSION,
  LABEL_SCRIPT,
  classifyPodRole,
  type ClusterCapabilities,
  type TestRunResource,
  type TestRunStage,
} from '../k8s/types';
import { watchWithReconnect, type WatchReconnectOptions } from '../k8s/watch';
import {
  aggregateRunnerSummaries,
  detectLogErrors,
  parseRunnerSummaryFromLogs,
} from '../script/summaryParser';
import type {
  AggregatedRunMetrics,
  K6RunnerSummaryPayload,
  LogDiagnostic,
} from '../script/types';
import { buildEfficiencyReport } from '../smart/efficiency';
import type { HistoryStore } from '../smart/history';
import type {
  EfficiencyReport,
  HistoryPodMetrics,
  HistoryScenarioStats,
  PodMetricSample as SmartPodMetricSample,
  SmartPlan,
} from '../smart/types';
import { formatDuration, parseK8sCpuToMillis, parseK8sMemoryToBytes } from '../units';
import { getLoggerConfig, logger } from '../../ui/logger';
import { isStructuredOutput } from '../../ui/output';
import { createSpinner } from '../../ui/spinner';
import { renderDashboardUrl } from './dashboard';
import { streamRunLogs } from './logs';
import { stopRun } from './stop';
import type { RunOutcomeResult, RunnerOutcome, WaitResult } from './types';

export type WaitRunClient = Pick<
  K8sClient,
  | 'getTestRun'
  | 'deleteTestRun'
  | 'patchTestRunAnnotations'
  | 'listPodsForRun'
  | 'listJobsForRun'
  | 'deleteJob'
  | 'listEvents'
  | 'getPodLogs'
  | 'streamPodLogs'
  | 'getPodMetrics'
>;

export interface EarlyFailureResult {
  failed: boolean;
  reason?: string;
  fatal?: boolean;
  code?: number;
}

export interface DetectEarlyFailureOptions {
  runName?: string;
  failedSchedulingGraceSec?: number;
  nowMs?: number;
}

export interface WaitForRunOptions {
  run: TestRunResource;
  namespace: string;
  capabilities?: Partial<ClusterCapabilities>;
  config: K6ctlConfig;
  currentUser: string;
  totalDurationSec?: number;
  startupTimeoutSec?: number;
  timeoutSec?: number;
  cleanupPolicy: CleanupPolicy;
  stopOnInterrupt?: boolean;
  followLogs?: boolean;
  hooks?: readonly HookDefinition[];
  hookContextBase?: {
    scriptPath: string;
    namespace: string;
    parallelism: number;
    profile: string;
  };
  historyStore?: HistoryStore;
  smartPlan?: SmartPlan | null;
  codeHash?: string;
  optionsHash?: string;
  profileKey?: string;
  scriptPath?: string;
  activeRunContext?: string;
  pollIntervalMs?: number;
  metricsIntervalMs?: number;
  watchOptions?: WatchReconnectOptions;
  signal?: AbortSignal;
  outputStream?: NodeJS.WritableStream;
  logsStream?: NodeJS.WritableStream;
  skipSigintHandler?: boolean;
  defaultWorkingDir?: string;
}

const TERMINAL_STAGES = new Set(['finished', 'error']);
const PRE_STARTED_STAGES = new Set(['', 'initialization', 'initialized', 'created']);
const NON_RUNNER_JOB_SUFFIX_RE = /(?:^|-)(?:initializer|starter|stopper)$/i;
const FATAL_WAITING_REASONS = new Set([
  'ImagePullBackOff',
  'ErrImagePull',
  'CrashLoopBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError',
]);

const DEFAULT_STARTUP_TIMEOUT_SEC = 180;
const DEFAULT_MIN_WAIT_TIMEOUT_SEC = 300;
const DEFAULT_WAIT_MARGIN_SEC = 180;
const DEFAULT_FAILED_SCHEDULING_GRACE_SEC = 15;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_METRICS_INTERVAL_MS = 15_000;
const STOP_ON_INTERRUPT_GRACE_MS = 8_000;

function isRunnerJob(job: k8s.V1Job): boolean {
  const labels = job.metadata?.labels ?? {};
  if (labels.runner === 'true') {
    return true;
  }
  const name = job.metadata?.name ?? '';
  return !NON_RUNNER_JOB_SUFFIX_RE.test(name);
}

/**
 * Extracts real exit codes from runner pods, falling back to Kubernetes Job status
 * if any runner pods were already garbage-collected (§8.1).
 */
export function extractRunnerOutcomes(
  pods: readonly k8s.V1Pod[],
  jobs: readonly k8s.V1Job[],
  expectedParallelism: number,
): RunnerOutcome[] {
  const outcomes: RunnerOutcome[] = [];
  const coveredJobs = new Set<string>();

  for (const pod of pods) {
    if (classifyPodRole(pod) !== 'runner') {
      continue;
    }

    const podName = pod.metadata?.name ?? 'unknown-runner';
    const jobName = pod.metadata?.labels?.['job-name'];
    const statuses = pod.status?.containerStatuses ?? [];

    let terminated: k8s.V1ContainerStateTerminated | undefined;
    let fatalWaiting: k8s.V1ContainerStateWaiting | undefined;

    for (const cs of statuses) {
      if (cs.state?.terminated) {
        terminated = cs.state.terminated;
        break;
      }
      if (cs.lastState?.terminated && !terminated) {
        terminated = cs.lastState.terminated;
      }
      if (cs.state?.waiting?.reason && FATAL_WAITING_REASONS.has(cs.state.waiting.reason)) {
        fatalWaiting = cs.state.waiting;
      }
    }

    if (terminated) {
      const exitCode = terminated.exitCode;
      const reason = terminated.reason;
      const oomKilled = reason === 'OOMKilled' || exitCode === ExitCode.OOM_KILLED;
      outcomes.push({
        podName,
        ...(jobName ? { jobName } : {}),
        exitCode,
        ...(reason ? { reason } : {}),
        oomKilled,
        source: 'pod',
      });
      if (jobName) coveredJobs.add(jobName);
    } else if (fatalWaiting) {
      outcomes.push({
        podName,
        ...(jobName ? { jobName } : {}),
        exitCode: ExitCode.ERROR,
        reason: fatalWaiting.reason,
        oomKilled: false,
        source: 'pod',
      });
      if (jobName) coveredJobs.add(jobName);
    } else if (pod.status?.phase === 'Succeeded') {
      outcomes.push({
        podName,
        ...(jobName ? { jobName } : {}),
        exitCode: ExitCode.OK,
        reason: pod.status.reason ?? 'Completed',
        oomKilled: false,
        source: 'pod',
      });
      if (jobName) coveredJobs.add(jobName);
    } else if (pod.status?.phase === 'Failed') {
      const reason = pod.status.reason ?? 'Failed';
      outcomes.push({
        podName,
        ...(jobName ? { jobName } : {}),
        exitCode: reason === 'OOMKilled' ? ExitCode.OOM_KILLED : ExitCode.ERROR,
        reason,
        oomKilled: reason === 'OOMKilled',
        source: 'pod',
      });
      if (jobName) coveredJobs.add(jobName);
    }
  }

  // Fallback to Jobs if some runner pods were GC'd or missing (§8.1)
  if (outcomes.length < expectedParallelism || jobs.length > coveredJobs.size) {
    for (const job of jobs) {
      if (!isRunnerJob(job)) continue;
      const jobName = job.metadata?.name;
      if (!jobName || coveredJobs.has(jobName)) continue;

      const succeeded = job.status?.succeeded ?? 0;
      const failed = job.status?.failed ?? 0;
      const failedCond = (job.status?.conditions ?? []).find(
        (c) => c.type === 'Failed' && c.status === 'True',
      );
      const completeCond = (job.status?.conditions ?? []).find(
        (c) => c.type === 'Complete' && c.status === 'True',
      );

      if (failed > 0 || failedCond) {
        outcomes.push({
          podName: jobName,
          jobName,
          exitCode: ExitCode.ERROR,
          reason: failedCond?.reason ?? 'JobFailed',
          oomKilled: false,
          source: 'job',
        });
        coveredJobs.add(jobName);
      } else if (succeeded > 0 || completeCond) {
        outcomes.push({
          podName: jobName,
          jobName,
          exitCode: ExitCode.OK,
          reason: 'JobSucceeded',
          oomKilled: false,
          source: 'job',
        });
        coveredJobs.add(jobName);
      }
    }
  }

  outcomes.sort((a, b) => a.podName.localeCompare(b.podName));
  return outcomes;
}

function parseTimestampMs(raw: unknown): number | null {
  if (!raw) return null;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Detects early fatal conditions before or during a TestRun (§8.1, §8.2):
 * - ImagePullBackOff / ErrImagePull / CrashLoopBackOff / InvalidImageName / CreateContainerConfigError
 * - OOMKilled containers
 * - Failed initializer or starter pods
 * - Persistent FailedScheduling events (> 15s)
 * - Startup timeout while stuck before `started` (including B11 name-length diagnostics)
 */
export function detectEarlyFailure(
  pods: readonly k8s.V1Pod[],
  events: readonly k8s.CoreV1Event[],
  stage: TestRunStage | string,
  elapsedSec: number,
  startupTimeoutSec: number,
  opts: DetectEarlyFailureOptions = {},
): EarlyFailureResult {
  const graceSec = opts.failedSchedulingGraceSec ?? DEFAULT_FAILED_SCHEDULING_GRACE_SEC;
  const nowMs = opts.nowMs ?? Date.now();

  // 1. Inspect container statuses across all pods
  for (const pod of pods) {
    const podName = pod.metadata?.name ?? 'unknown-pod';
    const role = classifyPodRole(pod);
    const allStatuses = [
      ...(pod.status?.initContainerStatuses ?? []),
      ...(pod.status?.containerStatuses ?? []),
    ];

    for (const cs of allStatuses) {
      const waiting = cs.state?.waiting;
      if (waiting?.reason && FATAL_WAITING_REASONS.has(waiting.reason)) {
        const msg = waiting.message ? `: ${waiting.message}` : '';
        return {
          failed: true,
          fatal: true,
          code: ExitCode.ERROR,
          reason: `Pod "${podName}" (${role}) failed with ${waiting.reason}${msg}`,
        };
      }

      const term = cs.state?.terminated ?? cs.lastState?.terminated;
      if (term && (term.reason === 'OOMKilled' || term.exitCode === ExitCode.OOM_KILLED)) {
        return {
          failed: true,
          fatal: true,
          code: ExitCode.OOM_KILLED,
          reason: `Pod "${podName}" (${role}) was OOMKilled (exit 137).`,
        };
      }
    }

    // 2. Initializer or starter pod failed
    if (role === 'initializer' || role === 'starter') {
      const failedTerm = allStatuses.find(
        (cs) => cs.state?.terminated && cs.state.terminated.exitCode !== 0,
      )?.state?.terminated;

      if (pod.status?.phase === 'Failed' || failedTerm) {
        const detail = failedTerm
          ? ` (exit ${failedTerm.exitCode}${failedTerm.reason ? `, ${failedTerm.reason}` : ''})`
          : pod.status?.message
            ? `: ${pod.status.message}`
            : '';
        return {
          failed: true,
          fatal: true,
          code: ExitCode.ERROR,
          reason: `Pod "${podName}" (${role}) failed${detail}.`,
        };
      }
    }
  }

  // 3. Persistent FailedScheduling events (> graceSec)
  const podNames = new Set(pods.map((p) => p.metadata?.name).filter(Boolean));
  for (const ev of events) {
    if (ev.reason !== 'FailedScheduling') continue;
    const objName = ev.involvedObject?.name ?? '';
    const matchesRun =
      podNames.size === 0 ||
      podNames.has(objName) ||
      (opts.runName ? objName === opts.runName || objName.startsWith(`${opts.runName}-`) : true);
    if (!matchesRun) continue;

    const firstMs = parseTimestampMs(ev.firstTimestamp ?? ev.eventTime);
    const lastMs = parseTimestampMs(ev.lastTimestamp ?? ev.eventTime);
    let persistentSec = elapsedSec;
    if (firstMs !== null && lastMs !== null) {
      persistentSec = Math.max((lastMs - firstMs) / 1000, (nowMs - firstMs) / 1000);
    } else if (firstMs !== null) {
      persistentSec = (nowMs - firstMs) / 1000;
    }

    if (persistentSec > graceSec) {
      return {
        failed: true,
        fatal: true,
        code: ExitCode.ERROR,
        reason: `FailedScheduling for "${objName || 'pod'}" (> ${graceSec}s): ${ev.message ?? 'insufficient cluster resources or scheduling constraints'}.`,
      };
    }
  }

  // Fallback check on pod PodScheduled=False condition if events are absent
  for (const pod of pods) {
    if (pod.status?.phase !== 'Pending') continue;
    const unsched = (pod.status?.conditions ?? []).find(
      (c) => c.type === 'PodScheduled' && c.status === 'False' && c.reason === 'Unschedulable',
    );
    if (unsched) {
      const transMs = parseTimestampMs(unsched.lastTransitionTime ?? pod.metadata?.creationTimestamp);
      const pendingSec = transMs !== null ? (nowMs - transMs) / 1000 : elapsedSec;
      if (pendingSec > graceSec) {
        return {
          failed: true,
          fatal: true,
          code: ExitCode.ERROR,
          reason: `Pod "${pod.metadata?.name ?? 'unknown'}" unschedulable (FailedScheduling > ${graceSec}s): ${unsched.message ?? 'no matching nodes available'}.`,
        };
      }
    }
  }

  // 4. Startup timeout while still in pre-started stages
  const normalizedStage = String(stage ?? '').toLowerCase();
  if (PRE_STARTED_STAGES.has(normalizedStage) && elapsedSec >= startupTimeoutSec) {
    const hasInitializer = pods.some((p) => classifyPodRole(p) === 'initializer');
    const pendingPods = pods
      .filter((p) => p.status?.phase === 'Pending')
      .map((p) => p.metadata?.name)
      .filter(Boolean);

    let detail = `TestRun stuck in stage "${normalizedStage || 'pending'}" after ${formatDuration(startupTimeoutSec)} startup timeout.`;
    if ((normalizedStage === '' || normalizedStage === 'initialization') && !hasInitializer) {
      if (opts.runName && opts.runName.length > 45) {
        detail += ` No initializer pod was created — run name "${opts.runName}" (${opts.runName.length} chars) exceeds 45 chars, which causes k6-operator job-name labels to exceed Kubernetes' 63-char limit.`;
      } else {
        detail +=
          ' No initializer pod was created by k6-operator; verify the k6-operator controller is running and check operator logs.';
      }
    } else if (pendingPods.length > 0) {
      detail += ` Pending pod(s): ${pendingPods.join(', ')}.`;
    }

    return {
      failed: true,
      fatal: true,
      code: ExitCode.TIMEOUT,
      reason: detail,
    };
  }

  return { failed: false };
}

function mapExitCodeToResult(exitCode: number): RunOutcomeResult {
  switch (exitCode) {
    case ExitCode.OK:
      return 'passed';
    case ExitCode.THRESHOLDS_FAILED:
      return 'failed';
    case ExitCode.STOPPED:
    case ExitCode.INTERRUPTED:
      return 'stopped';
    case ExitCode.TIMEOUT:
      return 'timeout';
    default:
      return 'error';
  }
}

function safeParseCpuCores(raw?: string): number | undefined {
  if (!raw) return undefined;
  try {
    return parseK8sCpuToMillis(raw) / 1000;
  } catch {
    return undefined;
  }
}

function safeParseMemBytes(raw?: string): number | undefined {
  if (!raw) return undefined;
  try {
    return parseK8sMemoryToBytes(raw);
  } catch {
    return undefined;
  }
}

function buildSmartPodMetricSamples(
  pods: readonly k8s.V1Pod[],
  peaks: ReadonlyMap<string, { peakCpuCores: number; peakMemoryBytes: number }>,
): SmartPodMetricSample[] {
  const samples: SmartPodMetricSample[] = [];
  for (const pod of pods) {
    if (classifyPodRole(pod) !== 'runner') continue;
    const podName = pod.metadata?.name;
    if (!podName) continue;
    const peak = peaks.get(podName);
    if (!peak) continue;

    const primary = pod.spec?.containers?.[0];
    const req = primary?.resources?.requests;
    const lim = primary?.resources?.limits;

    samples.push({
      podName,
      peakCpuCores: Math.round(peak.peakCpuCores * 1000) / 1000,
      peakMemoryBytes: Math.round(peak.peakMemoryBytes),
      cpuRequestCores: safeParseCpuCores(req?.cpu),
      cpuLimitCores: safeParseCpuCores(lim?.cpu),
      memoryRequestBytes: safeParseMemBytes(req?.memory),
      memoryLimitBytes: safeParseMemBytes(lim?.memory),
    });
  }
  return samples;
}

function buildHistoryPodMetrics(
  podMetrics: readonly SmartPodMetricSample[],
  aggregated: AggregatedRunMetrics | null,
): HistoryPodMetrics | undefined {
  if (podMetrics.length === 0) return undefined;

  let maxCpu = 0;
  let maxMem = 0;
  let totalCpu = 0;
  let totalMem = 0;

  for (const m of podMetrics) {
    if (m.peakCpuCores !== undefined) {
      maxCpu = Math.max(maxCpu, m.peakCpuCores);
      totalCpu += m.peakCpuCores;
    }
    if (m.peakMemoryBytes !== undefined) {
      maxMem = Math.max(maxMem, m.peakMemoryBytes);
      totalMem += m.peakMemoryBytes;
    }
  }

  const out: HistoryPodMetrics = {};
  if (maxCpu > 0) out.peakCpuCores = Math.round(maxCpu * 1000) / 1000;
  if (maxMem > 0) out.peakMemoryBytes = Math.round(maxMem);

  if (aggregated) {
    if (totalMem > 0 && aggregated.peakVUs > 0) {
      out.memoryBytesPerVU = Math.round(totalMem / aggregated.peakVUs);
    }
    const totalRate = Object.values(aggregated.scenarios).reduce((sum, s) => sum + s.rate, 0);
    if (totalCpu > 0 && totalRate > 0) {
      out.cpuCoresPerIterPerSec = Math.round((totalCpu / totalRate) * 100000) / 100000;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function buildHistoryScenarioStats(
  aggregated: AggregatedRunMetrics,
): Record<string, HistoryScenarioStats> {
  const out: Record<string, HistoryScenarioStats> = {};
  for (const [name, scn] of Object.entries(aggregated.scenarios)) {
    if (!scn.iter || scn.iterations <= 0) continue;
    out[name] = {
      avgSec: Math.round((scn.iter.avgMs / 1000) * 10000) / 10000,
      p50Sec: Math.round((scn.iter.medMs / 1000) * 10000) / 10000,
      p95Sec: Math.round((scn.iter.p95Ms / 1000) * 10000) / 10000,
      p99Sec: Math.round((scn.iter.p99Ms / 1000) * 10000) / 10000,
      maxSec: Math.round((scn.iter.maxMs / 1000) * 10000) / 10000,
      samples: scn.iterations,
      rate: scn.rate,
      dropped: scn.dropped,
    };
  }
  return out;
}

async function stopWithBriefFallback(
  client: WaitRunClient,
  kc: k8s.KubeConfig,
  run: TestRunResource,
  namespace: string,
  currentUser: string,
  capabilities?: Partial<ClusterCapabilities>,
): Promise<void> {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      stopRun(client, kc, {
        run,
        namespace,
        currentUser,
        capabilities,
        proxyTimeoutMs: 4_000,
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Graceful stop timed out'));
        }, STOP_ON_INTERRUPT_GRACE_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } catch {
    if (timedOut) {
      logger.warn('Graceful stop timed out on interrupt; forcing runner Job deletion.');
      await stopRun(client, kc, {
        run,
        namespace,
        currentUser,
        force: true,
        capabilities,
      }).catch(() => undefined);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Waits for a TestRun to complete with watch-reconnect, live progress, metrics-server sampling,
 * early failure detection, SIGINT handling (§8.4), and strict finalization order (§8.2):
 * 1. Read runner exit codes, logs/summaries, and metrics
 * 2. Execute `postRun` hooks with `K6CTL_SUMMARY_FILE` while resources are still alive
 * 3. Apply `cleanupPolicy` in `finally` (skipped on Ctrl+C detach)
 * 4. Return structured `WaitResult`
 */
export async function waitForRun(
  client: WaitRunClient,
  kc: k8s.KubeConfig,
  opts: WaitForRunOptions,
): Promise<WaitResult> {
  const { namespace, config, currentUser, capabilities, cleanupPolicy } = opts;
  const runName = opts.run.metadata.name;
  const expectedParallelism = opts.run.spec?.parallelism ?? 1;
  const startupTimeoutSec = opts.startupTimeoutSec ?? DEFAULT_STARTUP_TIMEOUT_SEC;
  const timeoutSec =
    opts.timeoutSec ??
    Math.max(
      DEFAULT_MIN_WAIT_TIMEOUT_SEC,
      Math.ceil((opts.totalDurationSec ?? 0) + DEFAULT_WAIT_MARGIN_SEC),
    );
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const metricsIntervalMs = opts.metricsIntervalMs ?? DEFAULT_METRICS_INTERVAL_MS;
  const startMs = Date.now();

  let currentRun: TestRunResource = opts.run;
  let currentStage: string = String(opts.run.status?.stage ?? '');
  let hasReachedStarted = !PRE_STARTED_STAGES.has(currentStage.toLowerCase());
  let latestPods: k8s.V1Pod[] = [];
  const waitState: {
    earlyFailure: EarlyFailureResult | null;
    timedOut: boolean;
    interrupted: boolean;
    forceAbortImmediate: boolean;
    detached: boolean;
  } = {
    earlyFailure: null,
    timedOut: false,
    interrupted: false,
    forceAbortImmediate: false,
    detached: false,
  };
  let sigintCount = 0;

  const podMetricPeaks = new Map<string, { peakCpuCores: number; peakMemoryBytes: number }>();
  const watchAbort = new AbortController();
  const logsAbort = new AbortController();

  const spinner = createSpinner(`Waiting for ${runName}...`, {
    stream: opts.outputStream ?? getLoggerConfig().stream,
  });

  const collectMetricsSample = async (pods: readonly k8s.V1Pod[]): Promise<void> => {
    if (!capabilities?.canReadPodMetrics) return;
    const runnerNames = new Set(
      pods
        .filter((p) => classifyPodRole(p) === 'runner' && p.metadata?.name)
        .map((p) => p.metadata!.name!),
    );
    if (runnerNames.size === 0) return;

    try {
      const samples = await client.getPodMetrics(namespace, runnerNames);
      for (const s of samples) {
        const cpuCores = s.cpuMillis / 1000;
        const prev = podMetricPeaks.get(s.podName);
        if (!prev) {
          podMetricPeaks.set(s.podName, {
            peakCpuCores: cpuCores,
            peakMemoryBytes: s.memoryBytes,
          });
        } else {
          prev.peakCpuCores = Math.max(prev.peakCpuCores, cpuCores);
          prev.peakMemoryBytes = Math.max(prev.peakMemoryBytes, s.memoryBytes);
        }
      }
    } catch {
      // metrics-server is optional; ignore transient failures
    }
  };

  let resolveWaitLoop: (() => void) | null = null;
  let resolveSecondSigint: (() => void) | null = null;
  const secondSigintPromise = new Promise<'aborted'>((resolve) => {
    resolveSecondSigint = () => resolve('aborted');
  });
  let waitSettled = false;
  const finishWaitLoop = (): void => {
    if (waitSettled) return;
    waitSettled = true;
    watchAbort.abort();
    resolveWaitLoop?.();
  };

  let logsPromise: Promise<unknown> | null = null;
  let watchPromise: Promise<void> | null = null;
  let pollTimer: NodeJS.Timeout | undefined;
  let lastMetricsPollMs = 0;
  let pollInFlight = false;

  const onSigint = (): void => {
    sigintCount += 1;
    if (sigintCount === 1) {
      waitState.interrupted = true;
      waitState.detached = !opts.stopOnInterrupt;
      logsAbort.abort();
      finishWaitLoop();
    } else {
      waitState.forceAbortImmediate = true;
      logsAbort.abort();
      finishWaitLoop();
      resolveSecondSigint?.();
    }
  };

  const onExternalAbort = (): void => {
    waitState.interrupted = true;
    waitState.detached = !opts.stopOnInterrupt;
    logsAbort.abort();
    finishWaitLoop();
  };

  if (!opts.skipSigintHandler) {
    process.on('SIGINT', onSigint);
  }
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  // Wait phase (skipped if TestRun is already in a terminal stage)
  if (!TERMINAL_STAGES.has(currentStage.toLowerCase()) && !opts.signal?.aborted) {
    if (!opts.followLogs) {
      spinner.start(`Waiting for ${runName} (stage: ${currentStage || 'pending'})...`);
    }

    if (opts.followLogs) {
      const cfg = getLoggerConfig();
      const defaultLogsOut = isStructuredOutput(cfg.outputFormat) ? process.stderr : process.stdout;
      logsPromise = streamRunLogs(client, {
        runName,
        namespace,
        stdout: opts.logsStream ?? defaultLogsOut,
        signal: logsAbort.signal,
        pollIntervalMs: Math.min(pollIntervalMs, 1_500),
      }).catch((err) => {
        logger.debug(`Log streaming stopped: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    const watchPath = `/apis/${K6_GROUP}/${K6_VERSION}/namespaces/${encodeURIComponent(namespace)}/${K6_PLURAL}`;
    const watchParams: Record<string, string | number | boolean | undefined> = {
      fieldSelector: `metadata.name=${runName}`,
      ...(opts.run.metadata.resourceVersion
        ? { resourceVersion: opts.run.metadata.resourceVersion }
        : {}),
    };

    watchPromise = watchWithReconnect<TestRunResource>(
      kc,
      watchPath,
      watchParams,
      {
        onEvent(type, obj) {
          if (obj?.metadata?.name !== runName) return;
          if (type === 'DELETED') {
            currentStage = 'stopped';
            finishWaitLoop();
            return;
          }
          currentRun = obj;
          const nextStage = String(obj.status?.stage ?? '');
          currentStage = nextStage;
          if (!PRE_STARTED_STAGES.has(nextStage.toLowerCase())) {
            hasReachedStarted = true;
          }
          if (TERMINAL_STAGES.has(nextStage.toLowerCase())) {
            finishWaitLoop();
          }
        },
        onError(err) {
          logger.debug(
            `Watch error for TestRun "${runName}": ${err instanceof Error ? err.message : String(err)}`,
          );
        },
        async onRelist() {
          const latest = await client.getTestRun(runName, namespace);
          return {
            items: latest ? [latest] : [],
            resourceVersion: latest?.metadata.resourceVersion,
          };
        },
      },
      watchAbort.signal,
      opts.watchOptions,
    ).catch((err) => {
      logger.debug(`Watch terminated: ${err instanceof Error ? err.message : String(err)}`);
    });

    const runPollTick = async (): Promise<void> => {
      if (waitSettled || pollInFlight) return;
      pollInFlight = true;
      try {
        const now = Date.now();
        const elapsedSec = (now - startMs) / 1000;

        if (elapsedSec >= timeoutSec) {
          waitState.timedOut = true;
          finishWaitLoop();
          return;
        }

        const [pods, events] = await Promise.all([
          client.listPodsForRun(runName, namespace).catch(() => latestPods),
          capabilities?.canReadEvents !== false
            ? client.listEvents(namespace).catch(() => [] as k8s.CoreV1Event[])
            : Promise.resolve([] as k8s.CoreV1Event[]),
        ]);
        latestPods = pods;

        if (waitSettled) return;

        const stageForEarlyCheck = hasReachedStarted ? 'started' : currentStage;
        const early = detectEarlyFailure(
          pods,
          events,
          stageForEarlyCheck,
          elapsedSec,
          startupTimeoutSec,
          { runName, nowMs: now },
        );
        if (early.failed && early.fatal) {
          waitState.earlyFailure = early;
          finishWaitLoop();
          return;
        }

        if (now - lastMetricsPollMs >= metricsIntervalMs) {
          lastMetricsPollMs = now;
          await collectMetricsSample(pods);
        }

        if (waitSettled) return;

        if (!opts.followLogs) {
          const runnerPods = pods.filter((p) => classifyPodRole(p) === 'runner');
          const readyRunners = runnerPods.filter(
            (p) =>
              p.status?.phase === 'Running' ||
              p.status?.phase === 'Succeeded' ||
              (p.status?.containerStatuses ?? []).some((cs) => cs.ready),
          ).length;

          let vusPart = '';
          if (currentStage.toLowerCase() === 'started' && capabilities?.canProxyPods) {
            const runningNames = runnerPods
              .filter((p) => p.status?.phase === 'Running' && p.metadata?.name)
              .map((p) => p.metadata!.name!);
            if (runningNames.length > 0) {
              const statuses = await Promise.all(
                runningNames.map((podName) =>
                  getRunnerStatus(kc, namespace, podName, 2_000).catch(() => null),
                ),
              );
              const responded = statuses.filter(
                (s): s is NonNullable<typeof s> => s !== null && s !== undefined,
              );
              if (responded.length > 0) {
                const totalVUs = responded.reduce((sum, s) => sum + s.vus, 0);
                vusPart = ` · ${totalVUs} VUs`;
              }
            }
          }

          const elapsedStr = formatDuration(Math.floor(elapsedSec));
          const estStr =
            opts.totalDurationSec && opts.totalDurationSec > 0
              ? ` / ~${formatDuration(Math.ceil(opts.totalDurationSec))}`
              : '';
          spinner.update(
            `${runName} · stage: ${currentStage || 'pending'} · runners: ${readyRunners}/${expectedParallelism}${vusPart} · ${elapsedStr}${estStr}`,
          );
        }
      } finally {
        pollInFlight = false;
      }
    };

    await new Promise<void>((resolve) => {
      resolveWaitLoop = resolve;
      if (waitSettled) {
        resolve();
        return;
      }
      // Run an immediate tick and schedule periodic ticks
      void runPollTick();
      pollTimer = setInterval(() => {
        void runPollTick();
      }, pollIntervalMs);
      if (typeof pollTimer.unref === 'function') {
        pollTimer.unref();
      }
    });
  }

  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
  watchAbort.abort();
  spinner.stop();

  if (watchPromise) {
    await watchPromise.catch(() => undefined);
  }
  if (logsPromise) {
    logsAbort.abort();
    await Promise.race([
      logsPromise,
      new Promise<void>((r) => setTimeout(r, 300)),
    ]);
  }

  // Handle SIGINT detach / stop-on-interrupt (§8.4)
  if (waitState.interrupted) {
    try {
      if (waitState.detached) {
        logger.warn(`Detached from TestRun "${runName}". The test is still running in namespace "${namespace}".`);
        logger.info(`Re-attach: k6ctl wait ${runName} -n ${namespace}`);
        logger.info(`Stop run:  k6ctl stop ${runName} -n ${namespace}`);

        const durationSec = Math.max(0, Math.round(((Date.now() - startMs) / 1000) * 100) / 100);
        return {
          runName,
          namespace,
          stage: currentStage || 'started',
          exitCode: ExitCode.INTERRUPTED,
          result: 'stopped',
          durationSec,
          runners: [],
          expectedParallelism,
          aggregated: null,
          efficiency: null,
          logDiagnostics: [],
          cleanedUp: false,
          cleanupPolicy,
          detached: true,
        };
      }

      // --stop-on-interrupt: stop the run unless second SIGINT aborts immediately
      if (!waitState.forceAbortImmediate) {
        logger.warn(`Interrupt received: stopping TestRun "${runName}" in namespace "${namespace}"...`);
        await Promise.race([
          stopWithBriefFallback(client, kc, currentRun, namespace, currentUser, capabilities),
          secondSigintPromise,
        ]);
      }

      let cleanedUp = false;
      if (!waitState.forceAbortImmediate && cleanupPolicy === 'always') {
        const deleted = await Promise.race([
          client.deleteTestRun(runName, namespace).catch(() => false),
          secondSigintPromise.then(() => false),
        ]);
        cleanedUp = Boolean(deleted);
      }

      const durationSec = Math.max(0, Math.round(((Date.now() - startMs) / 1000) * 100) / 100);
      return {
        runName,
        namespace,
        stage: 'stopped',
        exitCode: ExitCode.INTERRUPTED,
        result: 'stopped',
        durationSec,
        runners: [],
        expectedParallelism,
        aggregated: null,
        efficiency: null,
        logDiagnostics: [],
        cleanedUp,
        cleanupPolicy,
        detached: false,
      };
    } finally {
      if (!opts.skipSigintHandler) {
        process.removeListener('SIGINT', onSigint);
      }
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  // =========================================================================
  // Strict Finalization Sequence (§8.2):
  //   1. Read pods, jobs, exit codes, logs, metrics, efficiency, save history
  //   2. Write temp summary JSON & run postRun hooks BEFORE cleanup
  //   3. Apply cleanupPolicy in `finally`
  // =========================================================================
  let finalExitCode: number = ExitCode.OK;
  let cleanedUp = false;
  let waitResult!: WaitResult;

  try {
    // --- Step 1: Read data while resources are still alive ---
    const [refreshedRun, finalPods, finalJobs] = await Promise.all([
      client.getTestRun(runName, namespace).catch(() => null),
      client.listPodsForRun(runName, namespace).catch(() => latestPods),
      client.listJobsForRun(runName, namespace).catch(() => [] as k8s.V1Job[]),
    ]);

    if (refreshedRun) {
      currentRun = refreshedRun;
      if (refreshedRun.status?.stage) {
        currentStage = String(refreshedRun.status.stage);
      }
    }

    await collectMetricsSample(finalPods);

    const runners = extractRunnerOutcomes(finalPods, finalJobs, expectedParallelism);

    // Read logs of runner pods for K6CTL_SUMMARY extraction and error diagnostics
    const runnerPods = finalPods.filter((p) => classifyPodRole(p) === 'runner' && p.metadata?.name);
    const summaryEntries: Array<{ podName: string; payload: K6RunnerSummaryPayload }> = [];
    const logChunks: string[] = [];

    if (capabilities?.canReadPodsLogs !== false && runnerPods.length > 0) {
      const logResults = await Promise.all(
        runnerPods.map(async (pod) => {
          const podName = pod.metadata!.name!;
          try {
            const text = await client.getPodLogs(podName, namespace);
            return { podName, text };
          } catch {
            return { podName, text: '' };
          }
        }),
      );

      for (const entry of logResults) {
        if (!entry.text) continue;
        logChunks.push(entry.text);
        const parsed = parseRunnerSummaryFromLogs(entry.text);
        if (parsed) {
          summaryEntries.push({ podName: entry.podName, payload: parsed });
        }
      }
    }

    const aggregated: AggregatedRunMetrics | null =
      summaryEntries.length > 0 ? aggregateRunnerSummaries(summaryEntries) : null;
    const logDiagnostics: LogDiagnostic[] =
      logChunks.length > 0 ? detectLogErrors(logChunks.join('\n')) : [];

    const podMetrics = buildSmartPodMetricSamples(finalPods, podMetricPeaks);
    const oomPods = runners.filter((r) => r.oomKilled).map((r) => r.podName);

    const efficiency: EfficiencyReport | null =
      aggregated && opts.smartPlan
        ? buildEfficiencyReport({
            plan: opts.smartPlan,
            aggregated,
            podMetrics: podMetrics.length > 0 ? podMetrics : undefined,
            oomPods,
          })
        : null;

    // Determine final exit code & outcome
    let failureReason: string | undefined;
    if (waitState.timedOut) {
      finalExitCode = ExitCode.TIMEOUT;
      failureReason = `Timed out waiting for TestRun "${runName}" after ${formatDuration(timeoutSec)}.`;
    } else if (waitState.earlyFailure?.failed) {
      finalExitCode = waitState.earlyFailure.code ?? ExitCode.ERROR;
      failureReason = waitState.earlyFailure.reason;
    } else if (runners.length > 0) {
      finalExitCode = pickWorstExitCode(runners.map((r) => r.exitCode));
      if (currentStage.toLowerCase() === 'error' && finalExitCode === ExitCode.OK) {
        finalExitCode = ExitCode.ERROR;
      }
    } else if (currentStage.toLowerCase() === 'error') {
      finalExitCode = ExitCode.ERROR;
      failureReason = `TestRun "${runName}" entered stage "error".`;
    } else if (
      currentStage.toLowerCase() === 'stopped' ||
      Boolean(currentRun.metadata.annotations?.[ANNOTATION_STOPPED_BY])
    ) {
      finalExitCode = ExitCode.STOPPED;
    } else {
      finalExitCode = ExitCode.OK;
    }

    const result: RunOutcomeResult = mapExitCodeToResult(finalExitCode);
    const endMs = Date.now();
    const durationSec = Math.max(0, Math.round(((endMs - startMs) / 1000) * 100) / 100);

    // Persist valid measurements to local HistoryStore (excluding OOM / fatal infra / script errors)
    let savedToHistory = false;
    if (
      opts.historyStore &&
      opts.codeHash &&
      aggregated &&
      oomPods.length === 0 &&
      (finalExitCode === ExitCode.OK || finalExitCode === ExitCode.THRESHOLDS_FAILED)
    ) {
      const scenarioStats = buildHistoryScenarioStats(aggregated);
      if (Object.keys(scenarioStats).length > 0) {
        const historyPodMetrics = buildHistoryPodMetrics(podMetrics, aggregated);
        try {
          await opts.historyStore.saveRunRecord(
            {
              codeHash: opts.codeHash,
              context: opts.activeRunContext ?? 'default',
              namespace,
              profileKey: opts.profileKey ?? 'default',
            },
            {
              runName,
              optionsHash: opts.optionsHash,
              parallelism: expectedParallelism,
              exitCode: finalExitCode,
              scenarios: scenarioStats,
              podMetrics: historyPodMetrics,
              scriptName:
                currentRun.metadata.labels?.[LABEL_SCRIPT] ??
                (opts.scriptPath ? path.basename(opts.scriptPath) : undefined),
            },
          );
          savedToHistory = true;
        } catch (err) {
          logger.debug(
            `Could not save run history record: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const scriptLabel =
      currentRun.metadata.labels?.[LABEL_SCRIPT] ??
      (opts.scriptPath ? path.basename(opts.scriptPath) : runName);
    const dashboardUrl = renderDashboardUrl(config.output.dashboardUrlTemplate, {
      name: runName,
      namespace,
      script: scriptLabel,
      startMs,
      endMs,
    });

    waitResult = {
      runName,
      namespace,
      stage: currentStage || (waitState.timedOut ? 'timeout' : 'finished'),
      exitCode: finalExitCode,
      result,
      durationSec,
      runners,
      expectedParallelism,
      aggregated,
      efficiency,
      ...(podMetrics.length > 0 ? { podMetrics } : {}),
      logDiagnostics,
      ...(dashboardUrl ? { dashboardUrl } : {}),
      cleanedUp: false,
      cleanupPolicy,
      ...(failureReason ? { failureReason } : {}),
      savedToHistory,
    };

    // --- Step 2: Execute postRun hooks BEFORE cleaning up cluster resources (§8.2, §12) ---
    if (opts.hooks && opts.hooks.length > 0) {
      const summaryFile = path.join(
        os.tmpdir(),
        `k6ctl-summary-${runName}-${crypto.randomBytes(4).toString('hex')}.json`,
      );
      try {
        await fs.writeFile(summaryFile, `${JSON.stringify(waitResult, null, 2)}\n`, 'utf8');
        const hookCtx: HookExecutionContext = {
          scriptPath: opts.hookContextBase?.scriptPath ?? opts.scriptPath ?? '',
          namespace: opts.hookContextBase?.namespace ?? namespace,
          parallelism: opts.hookContextBase?.parallelism ?? expectedParallelism,
          profile: opts.hookContextBase?.profile ?? opts.profileKey ?? '',
          phase: 'postRun',
          runName,
          result,
          exitCode: finalExitCode,
          durationSeconds: Math.round(durationSec),
          summaryFile,
        };
        await executeHooks(opts.hooks, hookCtx, {
          defaultWorkingDir: opts.defaultWorkingDir,
        });
      } finally {
        await fs.rm(summaryFile, { force: true }).catch(() => undefined);
      }
    }
  } finally {
    if (!opts.skipSigintHandler) {
      process.removeListener('SIGINT', onSigint);
    }
    opts.signal?.removeEventListener('abort', onExternalAbort);

    // --- Step 3: Cleanup according to cleanupPolicy (§8.2) ---
    const shouldCleanup =
      cleanupPolicy === 'always' ||
      (cleanupPolicy === 'on-success' && finalExitCode === ExitCode.OK);

    if (shouldCleanup) {
      cleanedUp = await client.deleteTestRun(runName, namespace).catch((err) => {
        logger.warn(
          `Failed to clean up TestRun "${runName}": ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      });
    } else if (cleanupPolicy === 'on-success' && finalExitCode !== ExitCode.OK) {
      logger.info(
        `Preserving TestRun "${runName}" for troubleshooting (exit ${finalExitCode}). Inspect logs with: k6ctl logs ${runName} -n ${namespace}`,
      );
    }
  }

  waitResult.cleanedUp = cleanedUp;
  return waitResult;
}
