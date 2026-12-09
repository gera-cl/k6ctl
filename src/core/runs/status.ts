import type * as k8s from '@kubernetes/client-node';
import type { K8sClient } from '../k8s/client';
import { getRunnerStatus } from '../k8s/proxy';
import {
  ANNOTATION_STOPPED_BY,
  LABEL_PROFILE,
  LABEL_SCRIPT,
  LABEL_USER,
  classifyPodRole,
  type ClusterCapabilities,
  type K6RestStatus,
  type TestRunResource,
} from '../k8s/types';
import { formatDuration } from '../units';
import { bold, cyan, green, red, yellow } from '../../ui/colors';
import { renderTable } from '../../ui/table';
import type {
  ActiveVUsSnapshot,
  PodStatusDetail,
  RunEventSummary,
  StatusReport,
} from './types';

export type StatusClient = Pick<K8sClient, 'getTestRun' | 'listPodsForRun' | 'listEvents'>;

export interface CollectRunStatusOptions {
  run: TestRunResource;
  namespace: string;
  capabilities?: Partial<ClusterCapabilities>;
  wide?: boolean;
  proxyTimeoutMs?: number;
}

export interface WatchRunStatusOptions extends CollectRunStatusOptions {
  intervalMs?: number;
  stream?: NodeJS.WritableStream;
  signal?: AbortSignal;
  onUpdate?: (report: StatusReport) => void;
}

const TERMINAL_STAGES = new Set(['finished', 'error']);

function extractPodStatusDetail(pod: k8s.V1Pod): PodStatusDetail {
  const name = pod.metadata?.name ?? 'unknown';
  const role = classifyPodRole(pod);
  const phase = pod.status?.phase ?? 'Unknown';
  const statuses = pod.status?.containerStatuses ?? [];
  const restarts = statuses.reduce((acc, s) => acc + (s.restartCount ?? 0), 0);
  const ready =
    phase === 'Succeeded' ||
    (statuses.length > 0 && statuses.every((s) => Boolean(s.ready)));

  let exitCode: number | undefined;
  let reason: string | undefined = pod.status?.reason;

  for (const cs of statuses) {
    if (cs.state?.terminated) {
      if (exitCode === undefined) {
        exitCode = cs.state.terminated.exitCode;
      }
      if (!reason && cs.state.terminated.reason) {
        reason = cs.state.terminated.reason;
      }
    } else if (cs.state?.waiting?.reason && !reason) {
      reason = cs.state.waiting.reason;
    }
  }

  const primaryContainer = pod.spec?.containers?.[0];
  const req = primaryContainer?.resources?.requests;
  const lim = primaryContainer?.resources?.limits;

  return {
    name,
    role,
    phase,
    ready,
    restarts,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(reason ? { reason } : {}),
    ...(pod.spec?.nodeName ? { nodeName: pod.spec.nodeName } : {}),
    ...(req?.cpu ? { cpuRequest: String(req.cpu) } : {}),
    ...(lim?.cpu ? { cpuLimit: String(lim.cpu) } : {}),
    ...(req?.memory ? { memoryRequest: String(req.memory) } : {}),
    ...(lim?.memory ? { memoryLimit: String(lim.memory) } : {}),
    ...(pod.metadata?.creationTimestamp
      ? { createdAt: String(pod.metadata.creationTimestamp) }
      : {}),
  };
}

function getEventTimestamp(ev: k8s.CoreV1Event): string | undefined {
  const raw = ev.lastTimestamp ?? ev.eventTime ?? ev.firstTimestamp;
  return raw ? String(raw) : undefined;
}

function filterWarningEvents(
  events: readonly k8s.CoreV1Event[],
  runName: string,
  podNames: ReadonlySet<string>,
): RunEventSummary[] {
  const matched: RunEventSummary[] = [];
  const prefix = `${runName}-`;

  for (const ev of events) {
    if (ev.type !== 'Warning') continue;
    const objName = ev.involvedObject?.name ?? '';
    const related =
      objName === runName || podNames.has(objName) || objName.startsWith(prefix);
    if (!related) continue;

    matched.push({
      type: ev.type ?? 'Warning',
      reason: ev.reason ?? 'Warning',
      message: (ev.message ?? '').trim(),
      involvedObject: objName,
      count: ev.count ?? 1,
      lastTimestamp: getEventTimestamp(ev),
    });
  }

  matched.sort((a, b) => {
    const ta = a.lastTimestamp ? Date.parse(a.lastTimestamp) : 0;
    const tb = b.lastTimestamp ? Date.parse(b.lastTimestamp) : 0;
    return tb - ta;
  });

  return matched.slice(0, 20);
}

/**
 * Collects live status for a TestRun including pods, Warning events, and active VUs via `pods/proxy` (§5.3, §8.1).
 */
export async function collectRunStatus(
  client: StatusClient,
  kc: k8s.KubeConfig,
  opts: CollectRunStatusOptions,
): Promise<StatusReport> {
  const runName = opts.run.metadata.name;
  const { namespace, capabilities } = opts;

  const [latestRun, pods, events] = await Promise.all([
    client.getTestRun(runName, namespace).catch(() => null),
    client.listPodsForRun(runName, namespace),
    capabilities?.canReadEvents !== false
      ? client.listEvents(namespace).catch(() => [] as k8s.CoreV1Event[])
      : Promise.resolve([] as k8s.CoreV1Event[]),
  ]);

  const run = latestRun ?? opts.run;
  const labels = run.metadata.labels ?? {};
  const annotations = run.metadata.annotations ?? {};
  const stage = String(run.status?.stage ?? '');
  const createdAt = run.metadata.creationTimestamp
    ? String(run.metadata.creationTimestamp)
    : undefined;
  const ageSec =
    createdAt && Number.isFinite(Date.parse(createdAt))
      ? Math.max(0, Math.floor((Date.now() - Date.parse(createdAt)) / 1000))
      : undefined;

  const podDetails = pods
    .map(extractPodStatusDetail)
    .sort((a, b) => a.name.localeCompare(b.name));

  const podNames = new Set(podDetails.map((p) => p.name));
  const warningEvents = filterWarningEvents(events, runName, podNames);

  let activeVUs: ActiveVUsSnapshot | null = null;
  if (stage.toLowerCase() === 'started' && capabilities?.canProxyPods) {
    const runningRunners = podDetails.filter(
      (p) => p.role === 'runner' && p.phase === 'Running',
    );
    if (runningRunners.length > 0) {
      const results = await Promise.all(
        runningRunners.map(async (p) => {
          const status = await getRunnerStatus(kc, namespace, p.name, opts.proxyTimeoutMs);
          return { podName: p.name, status };
        }),
      );

      const byPod: Record<string, K6RestStatus> = {};
      let totalVUs = 0;
      let totalVUsMax = 0;
      let respondedRunners = 0;

      for (const r of results) {
        if (r.status) {
          byPod[r.podName] = r.status;
          totalVUs += r.status.vus;
          totalVUsMax += r.status.vusMax;
          respondedRunners++;
        }
      }

      if (respondedRunners > 0) {
        activeVUs = {
          totalVUs,
          totalVUsMax,
          respondedRunners,
          totalRunners: runningRunners.length,
          byPod,
        };
      }
    }
  }

  return {
    run,
    name: runName,
    namespace,
    stage,
    parallelism: run.spec?.parallelism ?? 1,
    user: labels[LABEL_USER],
    script: labels[LABEL_SCRIPT],
    profile: labels[LABEL_PROFILE],
    stoppedBy: annotations[ANNOTATION_STOPPED_BY],
    createdAt,
    ageSec,
    pods: podDetails,
    warningEvents,
    activeVUs,
  };
}

function colorStage(stage: string): string {
  const lower = stage.toLowerCase();
  if (lower === 'finished') return green(stage);
  if (lower === 'error') return red(stage);
  if (lower === 'started') return cyan(stage);
  if (lower === 'stopped') return yellow(stage);
  return stage || 'pending';
}

export function formatStatusReport(
  report: StatusReport,
  opts: { wide?: boolean } = {},
): string {
  const lines: string[] = [];
  const ageText = report.ageSec !== undefined ? formatDuration(report.ageSec) : '-';

  lines.push(`${bold(report.name)}  (${report.namespace})  stage: ${colorStage(report.stage)}`);

  const metaParts: string[] = [`parallelism: ${report.parallelism}`];
  if (report.user) metaParts.push(`user: ${report.user}`);
  if (report.script) metaParts.push(`script: ${report.script}`);
  if (report.profile) metaParts.push(`profile: ${report.profile}`);
  metaParts.push(`age: ${ageText}`);
  if (report.stoppedBy) metaParts.push(`stopped-by: ${report.stoppedBy}`);
  lines.push(`  ${metaParts.join(' · ')}`);

  if (report.activeVUs) {
    lines.push(
      `  Active VUs: ${report.activeVUs.totalVUs} / ${report.activeVUs.totalVUsMax} (${report.activeVUs.respondedRunners}/${report.activeVUs.totalRunners} runners)`,
    );
  }

  lines.push('');

  const headers = opts.wide
    ? ['POD', 'ROLE', 'PHASE', 'READY', 'RESTARTS', 'EXIT/REASON', 'NODE', 'CPU REQ/LIM', 'MEM REQ/LIM']
    : ['POD', 'ROLE', 'PHASE', 'READY', 'RESTARTS', 'EXIT/REASON'];

  const rows = report.pods.map((p) => {
    const exitReason =
      p.exitCode !== undefined
        ? `${p.exitCode}${p.reason ? ` (${p.reason})` : ''}`
        : (p.reason ?? '-');
    const base = [
      p.name,
      p.role,
      p.phase,
      p.ready ? 'yes' : 'no',
      String(p.restarts),
      exitReason,
    ];
    if (opts.wide) {
      base.push(
        p.nodeName ?? '-',
        `${p.cpuRequest ?? '-'}/${p.cpuLimit ?? '-'}`,
        `${p.memoryRequest ?? '-'}/${p.memoryLimit ?? '-'}`,
      );
    }
    return base;
  });

  lines.push(
    renderTable(headers, rows, {
      emptyMessage: 'No pods created yet.',
    }),
  );

  if (report.warningEvents.length > 0) {
    lines.push('');
    lines.push(bold('Warning Events:'));
    for (const ev of report.warningEvents) {
      const countSuffix = ev.count > 1 ? ` (x${ev.count})` : '';
      lines.push(`  ${yellow('⚠')} [${ev.involvedObject}] ${ev.reason}${countSuffix}: ${ev.message}`);
    }
  }

  return lines.join('\n');
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Watches a TestRun status periodically, clearing the terminal when attached to a TTY,
 * until `finished` / `error` or `SIGINT` / signal abort (§5.3).
 */
export async function watchRunStatus(
  client: StatusClient,
  kc: k8s.KubeConfig,
  opts: WatchRunStatusOptions,
): Promise<StatusReport> {
  const intervalMs = opts.intervalMs ?? 2_000;
  const stream = opts.stream ?? process.stdout;
  const isStreamTTY = Boolean((stream as NodeJS.WriteStream).isTTY);

  const internalAbort = new AbortController();
  const externalSignal = opts.signal;

  const onExternalAbort = (): void => {
    internalAbort.abort();
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const onSigint = (): void => {
    internalAbort.abort();
  };
  if (!externalSignal) {
    process.once('SIGINT', onSigint);
  }

  let lastReport: StatusReport | null = null;

  try {
    while (!internalAbort.signal.aborted) {
      const report = await collectRunStatus(client, kc, opts);
      lastReport = report;

      if (opts.onUpdate) {
        opts.onUpdate(report);
      } else {
        if (isStreamTTY) {
          stream.write('\x1b[2J\x1b[H');
        }
        stream.write(`${formatStatusReport(report, { wide: opts.wide })}\n`);
      }

      if (TERMINAL_STAGES.has(report.stage.toLowerCase())) {
        break;
      }

      await abortableSleep(intervalMs, internalAbort.signal);
    }
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (!externalSignal) {
      process.removeListener('SIGINT', onSigint);
    }
  }

  return lastReport ?? (await collectRunStatus(client, kc, opts));
}
