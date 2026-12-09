import { UserAbortError } from '../errors';
import type { K8sClient } from '../k8s/client';
import {
  LABEL_MANAGED_BY,
  MANAGED_BY_VALUE,
  type TestRunResource,
} from '../k8s/types';
import { confirmPrompt } from '../../ui/prompts';
import { confirmOtherUserRun, resolveTargetRun } from './resolve';

export type RemoveRunsClient = Pick<
  K8sClient,
  | 'listTestRuns'
  | 'deleteTestRun'
  | 'removeOwnerReferences'
  | 'listManagedResources'
  | 'deleteConfigMap'
  | 'deletePVC'
  | 'deleteSecret'
  | 'deletePod'
>;

export interface RemoveRunsOptions {
  runArgs?: string[];
  namespace: string;
  currentUser: string;
  finished?: boolean;
  olderThanSec?: number;
  all?: boolean;
  keepScript?: boolean;
  yes?: boolean;
}

export interface PreservedScriptRef {
  kind: 'ConfigMap' | 'PersistentVolumeClaim';
  name: string;
}

export interface RemovedRunEntry {
  name: string;
  namespace: string;
  deleted: boolean;
  preservedScript?: PreservedScriptRef;
}

export interface RemoveRunsResult {
  mode: 'all' | 'filter' | 'targets';
  deletedRuns: RemovedRunEntry[];
  deletedOrphans: {
    configMaps: string[];
    pvcs: string[];
    secrets: string[];
    pods: string[];
  };
  skipped: string[];
}

const FINISHED_STAGES = new Set(['finished', 'error']);

function getPreservedScriptRef(run: TestRunResource): PreservedScriptRef | undefined {
  const cmName = run.spec?.script?.configMap?.name;
  if (cmName) {
    return { kind: 'ConfigMap', name: cmName };
  }
  const pvcName = run.spec?.script?.volumeClaim?.name;
  if (pvcName) {
    return { kind: 'PersistentVolumeClaim', name: pvcName };
  }
  return undefined;
}

async function deleteSingleRun(
  client: RemoveRunsClient,
  run: TestRunResource,
  namespace: string,
  keepScript: boolean,
): Promise<RemovedRunEntry> {
  let preservedScript: PreservedScriptRef | undefined;

  if (keepScript) {
    const scriptRef = getPreservedScriptRef(run);
    if (scriptRef) {
      // Remove ownerReferences BEFORE deleting TestRun so Kubernetes GC preserves the ConfigMap/PVC (§7.2)
      await client.removeOwnerReferences(scriptRef.kind, scriptRef.name, namespace);
      preservedScript = scriptRef;
    }
  }

  const deleted = await client.deleteTestRun(run.metadata.name, namespace);
  return {
    name: run.metadata.name,
    namespace,
    deleted,
    ...(preservedScript ? { preservedScript } : {}),
  };
}

function getRunAgeSec(run: TestRunResource, nowMs: number): number | null {
  const ts = run.metadata.creationTimestamp;
  if (!ts) return null;
  const parsed = Date.parse(String(ts));
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, (nowMs - parsed) / 1000);
}

/**
 * Deletes TestRuns and associated k6ctl-managed resources (§5.3, §7.2, §7.4).
 */
export async function removeRuns(
  client: RemoveRunsClient,
  opts: RemoveRunsOptions,
): Promise<RemoveRunsResult> {
  const { namespace, currentUser } = opts;
  const keepScript = Boolean(opts.keepScript);
  const yes = Boolean(opts.yes);

  const emptyOrphans = {
    configMaps: [] as string[],
    pvcs: [] as string[],
    secrets: [] as string[],
    pods: [] as string[],
  };

  // Mode 1: --all (deletes all resources labeled app.kubernetes.io/managed-by=k6ctl in the namespace)
  if (opts.all) {
    const managed = await client.listManagedResources(namespace);
    const totalCount =
      managed.testRuns.length +
      managed.configMaps.length +
      managed.pvcs.length +
      managed.secrets.length +
      managed.pods.length;

    if (totalCount === 0) {
      return {
        mode: 'all',
        deletedRuns: [],
        deletedOrphans: emptyOrphans,
        skipped: [],
      };
    }

    const summaryParts: string[] = [];
    if (managed.testRuns.length > 0) summaryParts.push(`${managed.testRuns.length} TestRun(s)`);
    if (managed.configMaps.length > 0) summaryParts.push(`${managed.configMaps.length} ConfigMap(s)`);
    if (managed.pvcs.length > 0) summaryParts.push(`${managed.pvcs.length} PVC(s)`);
    if (managed.secrets.length > 0) summaryParts.push(`${managed.secrets.length} Secret(s)`);
    if (managed.pods.length > 0) summaryParts.push(`${managed.pods.length} Pod(s)`);

    const confirmed = await confirmPrompt(
      `Delete ALL k6ctl-managed resources in namespace "${namespace}" (${summaryParts.join(', ')})?`,
      false,
      yes,
    );
    if (!confirmed) {
      throw new UserAbortError(`Aborted deletion of all managed resources in "${namespace}".`);
    }

    const preservedCMs = new Set<string>();
    const preservedPVCs = new Set<string>();
    const deletedRuns: RemovedRunEntry[] = [];

    for (const tr of managed.testRuns) {
      const entry = await deleteSingleRun(client, tr, namespace, keepScript);
      deletedRuns.push(entry);
      if (entry.preservedScript?.kind === 'ConfigMap') {
        preservedCMs.add(entry.preservedScript.name);
      } else if (entry.preservedScript?.kind === 'PersistentVolumeClaim') {
        preservedPVCs.add(entry.preservedScript.name);
      }
    }

    const deletedOrphans = {
      configMaps: [] as string[],
      pvcs: [] as string[],
      secrets: [] as string[],
      pods: [] as string[],
    };

    for (const pod of managed.pods) {
      const name = pod.metadata?.name;
      if (name && (await client.deletePod(name, namespace))) {
        deletedOrphans.pods.push(name);
      }
    }
    for (const secret of managed.secrets) {
      const name = secret.metadata?.name;
      if (name && (await client.deleteSecret(name, namespace))) {
        deletedOrphans.secrets.push(name);
      }
    }
    for (const cm of managed.configMaps) {
      const name = cm.metadata?.name;
      if (!name || preservedCMs.has(name)) continue;
      if (await client.deleteConfigMap(name, namespace)) {
        deletedOrphans.configMaps.push(name);
      }
    }
    for (const pvc of managed.pvcs) {
      const name = pvc.metadata?.name;
      if (!name || preservedPVCs.has(name)) continue;
      if (await client.deletePVC(name, namespace)) {
        deletedOrphans.pvcs.push(name);
      }
    }

    return {
      mode: 'all',
      deletedRuns,
      deletedOrphans,
      skipped: [],
    };
  }

  // Mode 2: --finished and/or --older-than
  if (opts.finished || opts.olderThanSec !== undefined) {
    const runs = await client.listTestRuns(namespace, `${LABEL_MANAGED_BY}=${MANAGED_BY_VALUE}`);
    const nowMs = Date.now();
    const targets: TestRunResource[] = [];
    const skipped: string[] = [];

    for (const run of runs) {
      const stage = String(run.status?.stage ?? '').toLowerCase();
      if (opts.finished && !FINISHED_STAGES.has(stage)) {
        skipped.push(run.metadata.name);
        continue;
      }

      if (opts.olderThanSec !== undefined) {
        const ageSec = getRunAgeSec(run, nowMs);
        if (ageSec === null || ageSec < opts.olderThanSec) {
          skipped.push(run.metadata.name);
          continue;
        }
      }

      targets.push(run);
    }

    for (const run of targets) {
      await confirmOtherUserRun(run, currentUser, 'delete', yes);
    }

    const deletedRuns: RemovedRunEntry[] = [];
    for (const run of targets) {
      deletedRuns.push(await deleteSingleRun(client, run, namespace, keepScript));
    }

    return {
      mode: 'filter',
      deletedRuns,
      deletedOrphans: emptyOrphans,
      skipped,
    };
  }

  // Mode 3: Explicit run targets or default most recent own run
  const targets: TestRunResource[] = [];
  const seenNames = new Set<string>();

  if (!opts.runArgs || opts.runArgs.length === 0) {
    const latest = await resolveTargetRun(client, { namespace, currentUser });
    targets.push(latest);
  } else {
    for (const arg of opts.runArgs) {
      const resolved = await resolveTargetRun(client, {
        runArg: arg,
        namespace,
        currentUser,
      });
      if (!seenNames.has(resolved.metadata.name)) {
        seenNames.add(resolved.metadata.name);
        targets.push(resolved);
      }
    }
  }

  for (const run of targets) {
    await confirmOtherUserRun(run, currentUser, 'delete', yes);
  }

  const deletedRuns: RemovedRunEntry[] = [];
  for (const run of targets) {
    deletedRuns.push(await deleteSingleRun(client, run, namespace, keepScript));
  }

  return {
    mode: 'targets',
    deletedRuns,
    deletedOrphans: emptyOrphans,
    skipped: [],
  };
}
