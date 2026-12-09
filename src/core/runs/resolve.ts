import { UserAbortError, ValidationError } from '../errors';
import type { K8sClient } from '../k8s/client';
import { LABEL_USER, type TestRunResource } from '../k8s/types';
import { confirmPrompt } from '../../ui/prompts';

export type ResolveRunClient = Pick<K8sClient, 'listTestRuns'>;

export interface ResolveTargetRunOptions {
  runArg?: string;
  namespace: string;
  currentUser: string;
}

function getCreationTimeMs(run: TestRunResource): number {
  const ts = run.metadata.creationTimestamp;
  if (!ts) return 0;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortRunsNewestFirst(runs: readonly TestRunResource[]): TestRunResource[] {
  return runs.slice().sort((a, b) => {
    const diff = getCreationTimeMs(b) - getCreationTimeMs(a);
    if (diff !== 0) return diff;
    return b.metadata.name.localeCompare(a.metadata.name);
  });
}

/**
 * Resolves a target TestRun (§5.1, §7.3):
 * - When `runArg` is omitted: picks the most recent TestRun labeled `k6ctl.io/user=<currentUser>`.
 * - When `runArg` is given: prefers exact name match, then unique prefix match in the namespace.
 */
export async function resolveTargetRun(
  client: ResolveRunClient,
  opts: ResolveTargetRunOptions,
): Promise<TestRunResource> {
  const { namespace, currentUser } = opts;
  const trimmedArg = opts.runArg?.trim();

  if (!trimmedArg) {
    const ownRuns = await client.listTestRuns(namespace, `${LABEL_USER}=${currentUser}`);
    if (ownRuns.length === 0) {
      throw new ValidationError(
        `No runs found for user "${currentUser}" in namespace "${namespace}".`,
        {
          hint: 'Run `k6ctl ls` to see available TestRuns in the namespace, or pass the run name explicitly.',
          details: { namespace, currentUser },
        },
      );
    }

    const sorted = sortRunsNewestFirst(ownRuns);
    return sorted[0];
  }

  const allRuns = await client.listTestRuns(namespace);

  const exact = allRuns.find((r) => r.metadata.name === trimmedArg);
  if (exact) {
    return exact;
  }

  const prefixMatches = allRuns.filter((r) => r.metadata.name.startsWith(trimmedArg));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }

  if (prefixMatches.length === 0) {
    throw new ValidationError(
      `TestRun "${trimmedArg}" not found in namespace "${namespace}".`,
      {
        hint: 'Run `k6ctl ls` to list existing runs in the namespace.',
        details: { runArg: trimmedArg, namespace },
      },
    );
  }

  const candidates = prefixMatches.map((r) => r.metadata.name).sort();
  throw new ValidationError(
    `Run prefix "${trimmedArg}" is ambiguous in namespace "${namespace}". Matching runs: ${candidates.join(', ')}.`,
    {
      hint: 'Specify a longer prefix or the full TestRun name.',
      details: { runArg: trimmedArg, namespace, candidates },
    },
  );
}

/**
 * Prompts for confirmation when mutating/deleting a run owned by a different user (§5.1).
 * Respects `--yes` and fails clearly without TTY.
 */
export async function confirmOtherUserRun(
  run: TestRunResource,
  currentUser: string,
  actionLabel: string,
  yesFlag: boolean,
): Promise<void> {
  const owner = run.metadata.labels?.[LABEL_USER];
  if (!owner || owner === currentUser) {
    return;
  }

  const confirmed = await confirmPrompt(
    `Run "${run.metadata.name}" belongs to user "${owner}". Proceed to ${actionLabel}?`,
    false,
    yesFlag,
  );

  if (!confirmed) {
    throw new UserAbortError(
      `Aborted "${actionLabel}" for run "${run.metadata.name}" (owned by "${owner}").`,
    );
  }
}
