import { PassThrough } from 'node:stream';
import type * as k8s from '@kubernetes/client-node';
import { ValidationError } from '../errors';
import { extractHttpStatusCode, type K8sClient } from '../k8s/client';
import { classifyPodRole, type PodRole } from '../k8s/types';
import { blue, cyan, gray, green, yellow } from '../../ui/colors';
import { logger } from '../../ui/logger';

export type LogsClient = Pick<
  K8sClient,
  'listPodsForRun' | 'getPodLogs' | 'streamPodLogs' | 'getTestRun'
>;

export type LogPodTypeFilter = 'runner' | 'initializer' | 'starter' | 'stopper';

export interface FetchOrStreamLogsOptions {
  runName: string;
  namespace: string;
  follow?: boolean;
  tail?: number;
  sinceSeconds?: number;
  pod?: string;
  type?: LogPodTypeFilter;
  runner?: number | string;
  container?: string;
  grep?: string;
  timestamps?: boolean;
  stdout?: NodeJS.WritableStream;
  signal?: AbortSignal;
  pollIntervalMs?: number;
}

export interface LogsExecutionResult {
  podsAttached: string[];
  linesEmitted: number;
}

const POD_COLOR_PALETTE: Array<(s: string) => string> = [cyan, green, yellow, blue, gray];
const TERMINAL_STAGES = new Set(['finished', 'error']);

function compileGrepRegex(pattern?: string): RegExp | null {
  if (pattern === undefined || pattern === '') {
    return null;
  }
  try {
    return new RegExp(pattern);
  } catch (err) {
    throw new ValidationError(`Invalid --grep regular expression "${pattern}": ${err instanceof Error ? err.message : String(err)}`, {
      hint: 'Provide a valid JavaScript regular expression.',
      cause: err,
    });
  }
}

export function formatShortPodName(podName: string, runName: string): string {
  const prefix = `${runName}-`;
  if (podName.startsWith(prefix) && podName.length > prefix.length) {
    return podName.slice(prefix.length);
  }
  return podName;
}

export function filterPodsForLogs(
  pods: readonly k8s.V1Pod[],
  opts: Pick<FetchOrStreamLogsOptions, 'pod' | 'type' | 'runner'>,
): k8s.V1Pod[] {
  const runnerId =
    opts.runner !== undefined && opts.runner !== '' ? String(opts.runner).trim() : undefined;

  return pods.filter((pod) => {
    const name = pod.metadata?.name ?? '';
    if (!name) return false;

    if (opts.pod && name !== opts.pod) {
      return false;
    }

    const role: PodRole = classifyPodRole(pod);
    if (opts.type && role !== opts.type) {
      return false;
    }

    if (runnerId !== undefined) {
      if (role !== 'runner') return false;
      const jobName = pod.metadata?.labels?.['job-name'] ?? '';
      const matchesName = name.includes(`-${runnerId}-`) || name.endsWith(`-${runnerId}`);
      const matchesJob = jobName.endsWith(`-${runnerId}`);
      if (!matchesName && !matchesJob) {
        return false;
      }
    }

    return true;
  });
}

function isPodReadyForLogs(pod: k8s.V1Pod): boolean {
  const phase = pod.status?.phase;
  if (phase === 'Running' || phase === 'Succeeded' || phase === 'Failed') {
    return true;
  }
  for (const cs of pod.status?.containerStatuses ?? []) {
    if (cs.state?.running || cs.state?.terminated) {
      return true;
    }
  }
  return false;
}

function resolveContainerName(pod: k8s.V1Pod, explicit?: string): string | undefined {
  if (explicit) return explicit;
  return pod.spec?.containers?.[0]?.name;
}

function sortPodsChronologically(pods: readonly k8s.V1Pod[]): k8s.V1Pod[] {
  return pods.slice().sort((a, b) => {
    const ta = a.metadata?.creationTimestamp ? Date.parse(String(a.metadata.creationTimestamp)) : 0;
    const tb = b.metadata?.creationTimestamp ? Date.parse(String(b.metadata.creationTimestamp)) : 0;
    if (ta !== tb) return ta - tb;
    return (a.metadata?.name ?? '').localeCompare(b.metadata?.name ?? '');
  });
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Fetches or streams live logs from pods belonging to a TestRun (§5.3).
 * In `--follow` mode, dynamically discovers and attaches to newly created pods until
 * the TestRun terminates (or `signal` is aborted).
 */
export async function fetchOrStreamLogs(
  client: LogsClient,
  opts: FetchOrStreamLogsOptions,
): Promise<LogsExecutionResult> {
  const grepRegex = compileGrepRegex(opts.grep);
  const outStream = opts.stdout ?? process.stdout;
  const colorByPod = new Map<string, (s: string) => string>();
  let nextColorIdx = 0;

  const getPrefix = (podName: string): string => {
    let colorFn = colorByPod.get(podName);
    if (!colorFn) {
      colorFn = POD_COLOR_PALETTE[nextColorIdx % POD_COLOR_PALETTE.length];
      nextColorIdx++;
      colorByPod.set(podName, colorFn);
    }
    const shortName = formatShortPodName(podName, opts.runName);
    return `${colorFn(`[${shortName}]`)} `;
  };

  let linesEmitted = 0;
  const emitLines = (podName: string, text: string): void => {
    const prefix = getPrefix(podName);
    const lines = text.split(/\r?\n/);
    // Remove single trailing empty element produced by trailing newline
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    for (const line of lines) {
      if (grepRegex && !grepRegex.test(line)) {
        continue;
      }
      outStream.write(`${prefix}${line}\n`);
      linesEmitted++;
    }
  };

  if (!opts.follow) {
    const allPods = await client.listPodsForRun(opts.runName, opts.namespace);
    const matched = sortPodsChronologically(filterPodsForLogs(allPods, opts));
    const podsAttached: string[] = [];

    for (const pod of matched) {
      const podName = pod.metadata?.name;
      if (!podName) continue;

      if (!isPodReadyForLogs(pod)) {
        logger.debug(`Skipping pod "${podName}" (phase: ${pod.status?.phase ?? 'Unknown'}) — logs not ready yet.`);
        continue;
      }

      try {
        const logs = await client.getPodLogs(podName, opts.namespace, {
          container: opts.container,
          tailLines: opts.tail,
          sinceSeconds: opts.sinceSeconds,
          timestamps: opts.timestamps,
        });
        podsAttached.push(podName);
        if (logs) {
          emitLines(podName, logs);
        }
      } catch (err) {
        const status = extractHttpStatusCode(err);
        if (status === 400) {
          logger.debug(`Pod "${podName}" container not started yet; skipping.`);
          continue;
        }
        throw err;
      }
    }

    return { podsAttached, linesEmitted };
  }

  // Dynamic follow mode (§5.3)
  const pollIntervalMs = opts.pollIntervalMs ?? 1_500;
  const signal = opts.signal;

  interface PodStreamEntry {
    podName: string;
    controller?: AbortController;
    stream: PassThrough;
    active: boolean;
    done: boolean;
  }

  const tracked = new Map<string, PodStreamEntry>();

  const abortAll = (): void => {
    for (const entry of tracked.values()) {
      try {
        entry.controller?.abort();
      } catch {
        // ignore abort errors
      }
      if (!entry.stream.destroyed) {
        entry.stream.end();
      }
    }
  };

  const onSignalAbort = (): void => {
    abortAll();
  };
  signal?.addEventListener('abort', onSignalAbort, { once: true });

  const attachPod = async (pod: k8s.V1Pod): Promise<void> => {
    const podName = pod.metadata?.name;
    if (!podName || tracked.has(podName)) return;

    const pass = new PassThrough();
    const entry: PodStreamEntry = {
      podName,
      stream: pass,
      active: true,
      done: false,
    };
    tracked.set(podName, entry);

    let remainder = '';
    const prefix = getPrefix(podName);

    pass.on('data', (chunk: Buffer | string) => {
      remainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const parts = remainder.split(/\r?\n/);
      remainder = parts.pop() ?? '';
      for (const line of parts) {
        if (grepRegex && !grepRegex.test(line)) {
          continue;
        }
        outStream.write(`${prefix}${line}\n`);
        linesEmitted++;
      }
    });

    const flushAndMarkDone = (): void => {
      if (remainder.length > 0) {
        if (!grepRegex || grepRegex.test(remainder)) {
          outStream.write(`${prefix}${remainder}\n`);
          linesEmitted++;
        }
        remainder = '';
      }
      entry.active = false;
      entry.done = true;
    };

    pass.once('end', flushAndMarkDone);
    pass.once('close', flushAndMarkDone);
    pass.once('error', () => {
      flushAndMarkDone();
    });

    try {
      const container = resolveContainerName(pod, opts.container);
      const controller = await client.streamPodLogs(podName, opts.namespace, container, pass, {
        follow: true,
        ...(opts.tail !== undefined ? { tailLines: opts.tail } : {}),
        ...(opts.sinceSeconds !== undefined ? { sinceSeconds: opts.sinceSeconds } : {}),
        ...(opts.timestamps !== undefined ? { timestamps: opts.timestamps } : {}),
      });
      entry.controller = controller;
      if (signal?.aborted) {
        controller.abort();
      }
    } catch (err) {
      const status = extractHttpStatusCode(err);
      if (status === 400) {
        // Container still starting; allow retry on next poll
        tracked.delete(podName);
        pass.destroy();
        return;
      }
      logger.debug(
        `Could not attach log stream to pod "${podName}": ${err instanceof Error ? err.message : String(err)}`,
      );
      flushAndMarkDone();
    }
  };

  try {
    while (!signal?.aborted) {
      const [run, pods] = await Promise.all([
        client.getTestRun(opts.runName, opts.namespace).catch(() => null),
        client.listPodsForRun(opts.runName, opts.namespace).catch(() => [] as k8s.V1Pod[]),
      ]);

      if (signal?.aborted) {
        break;
      }

      const matched = sortPodsChronologically(filterPodsForLogs(pods, opts));
      for (const pod of matched) {
        const podName = pod.metadata?.name;
        if (!podName || tracked.has(podName)) continue;
        if (isPodReadyForLogs(pod)) {
          await attachPod(pod);
        }
      }

      const stage = String(run?.status?.stage ?? '').toLowerCase();
      const runTerminal = !run || TERMINAL_STAGES.has(stage);

      if (runTerminal) {
        // Check if any tracked streams are still active
        const anyActive = Array.from(tracked.values()).some((e) => e.active);
        const anyPendingAttach = matched.some(
          (p) => p.metadata?.name && !tracked.has(p.metadata.name) && isPodReadyForLogs(p),
        );
        if (!anyActive && !anyPendingAttach) {
          break;
        }
      }

      await abortableSleep(pollIntervalMs, signal);
    }
  } finally {
    signal?.removeEventListener('abort', onSignalAbort);
    abortAll();
  }

  return {
    podsAttached: Array.from(tracked.keys()),
    linesEmitted,
  };
}

/**
 * Convenience wrapper used by `waitForRun` when `--follow` is enabled.
 */
export async function streamRunLogs(
  client: LogsClient,
  opts: Omit<FetchOrStreamLogsOptions, 'follow'>,
): Promise<LogsExecutionResult> {
  return fetchOrStreamLogs(client, { ...opts, follow: true });
}
