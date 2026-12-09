import type { K8sClient } from '../k8s/client';
import {
  ANNOTATION_STOPPED_BY,
  LABEL_MANAGED_BY,
  LABEL_PROFILE,
  LABEL_SCRIPT,
  LABEL_SCRIPT_HASH,
  LABEL_USER,
  MANAGED_BY_VALUE,
  type TestRunResource,
} from '../k8s/types';
import { formatDuration } from '../units';
import { cyan, green, red, yellow } from '../../ui/colors';
import { renderTable } from '../../ui/table';
import type { RunSummaryInfo } from './types';

export type ListRunsClient = Pick<K8sClient, 'listTestRuns'>;

export interface ListRunsOptions {
  namespace?: string;
  allNamespaces?: boolean;
  mine?: boolean;
  currentUser: string;
  stage?: string;
  labels?: Record<string, string>;
  includeUnmanaged?: boolean;
}

function getCreationTimeMs(run: TestRunResource): number {
  const ts = run.metadata.creationTimestamp;
  if (!ts) return 0;
  const parsed = Date.parse(String(ts));
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildLabelSelector(opts: ListRunsOptions): string | undefined {
  const parts: string[] = [];
  if (!opts.includeUnmanaged) {
    parts.push(`${LABEL_MANAGED_BY}=${MANAGED_BY_VALUE}`);
  }
  if (opts.mine) {
    parts.push(`${LABEL_USER}=${opts.currentUser}`);
  }
  if (opts.labels) {
    for (const [k, v] of Object.entries(opts.labels)) {
      parts.push(`${k}=${v}`);
    }
  }
  return parts.length > 0 ? parts.join(',') : undefined;
}

function toRunSummaryInfo(
  tr: TestRunResource,
  currentUser: string,
  defaultNamespace: string,
  nowMs: number,
): RunSummaryInfo {
  const labels = tr.metadata.labels ?? {};
  const annotations = tr.metadata.annotations ?? {};
  const user = labels[LABEL_USER] ?? '';
  const createdAt = tr.metadata.creationTimestamp
    ? String(tr.metadata.creationTimestamp)
    : undefined;
  const createdMs = createdAt ? Date.parse(createdAt) : NaN;
  const ageSec = Number.isFinite(createdMs)
    ? Math.max(0, Math.floor((nowMs - createdMs) / 1000))
    : undefined;

  return {
    name: tr.metadata.name,
    namespace: tr.metadata.namespace ?? defaultNamespace,
    stage: String(tr.status?.stage ?? ''),
    parallelism: tr.spec?.parallelism ?? 1,
    user: user || '-',
    isMine: Boolean(user && user === currentUser),
    script: labels[LABEL_SCRIPT],
    scriptHash: labels[LABEL_SCRIPT_HASH],
    profile: labels[LABEL_PROFILE],
    stoppedBy: annotations[ANNOTATION_STOPPED_BY],
    managedByK6ctl: labels[LABEL_MANAGED_BY] === MANAGED_BY_VALUE,
    createdAt,
    ageSec,
    labels,
    annotations,
    testRun: tr,
  };
}

/**
 * Lists TestRuns managed by k6ctl (by default across the target namespace or all namespaces),
 * filtered by `--mine`, `--stage`, and `--label`, sorted newest-first (§5.3, §7.3).
 */
export async function listRuns(
  client: ListRunsClient,
  opts: ListRunsOptions,
): Promise<RunSummaryInfo[]> {
  const targetNamespace = opts.allNamespaces ? undefined : (opts.namespace ?? 'default');
  const labelSelector = buildLabelSelector(opts);
  const rawRuns = await client.listTestRuns(targetNamespace, labelSelector);

  const nowMs = Date.now();
  const stageFilter = opts.stage?.trim().toLowerCase();

  const summaries = rawRuns
    .map((tr) => toRunSummaryInfo(tr, opts.currentUser, opts.namespace ?? 'default', nowMs))
    .filter((item) => {
      if (!opts.includeUnmanaged && !item.managedByK6ctl) {
        return false;
      }
      if (opts.mine && !item.isMine) {
        return false;
      }
      if (stageFilter && item.stage.toLowerCase() !== stageFilter) {
        return false;
      }
      if (opts.labels) {
        for (const [k, v] of Object.entries(opts.labels)) {
          if (item.labels[k] !== v) {
            return false;
          }
        }
      }
      return true;
    });

  summaries.sort((a, b) => {
    const diff = getCreationTimeMs(b.testRun) - getCreationTimeMs(a.testRun);
    if (diff !== 0) return diff;
    return b.name.localeCompare(a.name);
  });

  return summaries;
}

function colorStage(stage: string): string {
  const lower = stage.toLowerCase();
  if (lower === 'finished') return green(stage);
  if (lower === 'error') return red(stage);
  if (lower === 'started') return cyan(stage);
  if (lower === 'stopped') return yellow(stage);
  return stage || 'pending';
}

export function formatRunListTable(
  runs: readonly RunSummaryInfo[],
  opts: { allNamespaces?: boolean } = {},
): string {
  const headers = opts.allNamespaces
    ? ['NAMESPACE', 'NAME', 'STAGE', 'PODS', 'USER', 'SCRIPT', 'PROFILE', 'AGE']
    : ['NAME', 'STAGE', 'PODS', 'USER', 'SCRIPT', 'PROFILE', 'AGE'];

  const rows = runs.map((r) => {
    const userDisplay = r.isMine ? cyan(`${r.user} (you)`) : r.user;
    const ageDisplay = r.ageSec !== undefined ? formatDuration(r.ageSec) : '-';
    const base = [
      r.name,
      colorStage(r.stage),
      String(r.parallelism),
      userDisplay,
      r.script ?? '-',
      r.profile ?? '-',
      ageDisplay,
    ];
    return opts.allNamespaces ? [r.namespace, ...base] : base;
  });

  return renderTable(headers, rows, {
    emptyMessage: 'No k6ctl TestRuns found.',
  });
}
