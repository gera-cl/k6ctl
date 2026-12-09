import type * as k8s from '@kubernetes/client-node';
import { isForbiddenError, type K8sClient } from '../k8s/client';
import { stopRunnerGracefully } from '../k8s/proxy';
import {
  ANNOTATION_STOPPED_BY,
  classifyPodRole,
  type ClusterCapabilities,
  type TestRunResource,
} from '../k8s/types';
import { logger } from '../../ui/logger';
import type { StopResult } from './types';

export type StopRunClient = Pick<
  K8sClient,
  'patchTestRunAnnotations' | 'listPodsForRun' | 'listJobsForRun' | 'deleteJob'
>;

export interface StopRunOptions {
  run: TestRunResource;
  namespace: string;
  currentUser: string;
  force?: boolean;
  capabilities?: Partial<ClusterCapabilities>;
  proxyTimeoutMs?: number;
}

const NON_RUNNER_JOB_SUFFIX_RE = /(?:^|-)(?:initializer|starter|stopper)$/i;

function isRunnerJob(job: k8s.V1Job): boolean {
  const labels = job.metadata?.labels ?? {};
  if (labels.runner === 'true') {
    return true;
  }
  const name = job.metadata?.name ?? '';
  if (NON_RUNNER_JOB_SUFFIX_RE.test(name)) {
    return false;
  }
  return true;
}

/**
 * Stops a running TestRun (§8.4):
 * - Annotates the TestRun with `k6ctl.io/stopped-by: <currentUser>`.
 * - By default sends graceful `PATCH /v1/status` (`stopped: true`) via `pods/proxy` to every Running runner pod.
 * - Falls back automatically to deleting runner Jobs (`Background`) when `--force` is set, RBAC denies `pods/proxy`,
 *   or no runner accepts the graceful stop.
 */
export async function stopRun(
  client: StopRunClient,
  kc: k8s.KubeConfig,
  opts: StopRunOptions,
): Promise<StopResult> {
  const { run, namespace, currentUser } = opts;
  const runName = run.metadata.name;
  const force = Boolean(opts.force);
  const canProxyPods = opts.capabilities?.canProxyPods !== false;

  const currentStage = String(run.status?.stage ?? '').toLowerCase();
  if (!force && (currentStage === 'finished' || currentStage === 'error')) {
    logger.warn(`TestRun "${runName}" is already in terminal stage "${currentStage}"; nothing to stop.`);
    return {
      runName,
      namespace,
      mode: 'graceful',
      stoppedRunners: [],
      deletedJobs: [],
      fallbackUsed: false,
      stoppedBy: run.metadata.annotations?.[ANNOTATION_STOPPED_BY] ?? currentUser,
    };
  }

  try {
    await client.patchTestRunAnnotations(runName, namespace, {
      [ANNOTATION_STOPPED_BY]: currentUser,
    });
  } catch (err) {
    logger.warn(
      `Could not annotate TestRun "${runName}" with ${ANNOTATION_STOPPED_BY}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  let fallbackUsed = false;

  if (!force && canProxyPods) {
    const pods = await client.listPodsForRun(runName, namespace);
    const activeRunnerNames = pods
      .filter((pod) => classifyPodRole(pod) === 'runner' && pod.status?.phase === 'Running')
      .map((pod) => pod.metadata?.name)
      .filter((name): name is string => Boolean(name));

    if (activeRunnerNames.length > 0) {
      let permissionDenied = false;
      const stoppedRunners: string[] = [];

      const results = await Promise.all(
        activeRunnerNames.map(async (podName) => {
          try {
            const accepted = await stopRunnerGracefully(
              kc,
              namespace,
              podName,
              opts.proxyTimeoutMs,
            );
            return { podName, accepted };
          } catch (err) {
            if (isForbiddenError(err)) {
              permissionDenied = true;
            }
            return { podName, accepted: false };
          }
        }),
      );

      for (const r of results) {
        if (r.accepted) {
          stoppedRunners.push(r.podName);
        }
      }

      if (!permissionDenied && stoppedRunners.length > 0) {
        if (stoppedRunners.length < activeRunnerNames.length) {
          logger.warn(
            `Graceful stop accepted by ${stoppedRunners.length}/${activeRunnerNames.length} runner pod(s) for "${runName}".`,
          );
        }
        return {
          runName,
          namespace,
          mode: 'graceful',
          stoppedRunners,
          deletedJobs: [],
          fallbackUsed: false,
          stoppedBy: currentUser,
        };
      }

      fallbackUsed = true;
      logger.warn(
        permissionDenied
          ? `Graceful stop via pods/proxy denied by RBAC for "${runName}"; falling back to forced Job deletion.`
          : `No runner pod responded to graceful stop via pods/proxy for "${runName}"; falling back to forced Job deletion.`,
      );
    } else {
      fallbackUsed = true;
      logger.warn(
        `No Running runner pods found for "${runName}" to stop gracefully; falling back to forced Job deletion.`,
      );
    }
  } else if (!force && !canProxyPods) {
    fallbackUsed = true;
    logger.warn(
      `pods/proxy permission unavailable for "${runName}"; falling back to forced Job deletion.`,
    );
  }

  // Force mode (explicit or automatic fallback): delete runner Jobs with Background propagation
  const jobs = await client.listJobsForRun(runName, namespace);
  const runnerJobs = jobs.filter(isRunnerJob);
  const deletedJobs: string[] = [];

  await Promise.all(
    runnerJobs.map(async (job) => {
      const jobName = job.metadata?.name;
      if (!jobName) return;
      const deleted = await client.deleteJob(jobName, namespace, 'Background');
      if (deleted) {
        deletedJobs.push(jobName);
      }
    }),
  );

  deletedJobs.sort();

  return {
    runName,
    namespace,
    mode: 'force',
    stoppedRunners: [],
    deletedJobs,
    fallbackUsed,
    stoppedBy: currentUser,
  };
}
