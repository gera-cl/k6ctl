import type { Command } from 'commander';
import { ExitCode, RunExecutionError, ValidationError } from '../../core/errors';
import { detectClusterCapabilities } from '../../core/k8s/capabilities';
import {
  ANNOTATION_OPTIONS_HASH,
  ANNOTATION_SCRIPT_PATH,
  LABEL_PROFILE,
  LABEL_SCRIPT_HASH,
} from '../../core/k8s/types';
import { formatRunListTable, listRuns } from '../../core/runs/list';
import { fetchOrStreamLogs, type LogPodTypeFilter } from '../../core/runs/logs';
import { formatRunSummary } from '../../core/runs/planFormatter';
import { removeRuns } from '../../core/runs/remove';
import { confirmOtherUserRun, resolveTargetRun } from '../../core/runs/resolve';
import {
  collectRunStatus,
  formatStatusReport,
  watchRunStatus,
} from '../../core/runs/status';
import { stopRun } from '../../core/runs/stop';
import type { StatusReport } from '../../core/runs/types';
import { waitForRun } from '../../core/runs/wait';
import { parseDurationToSeconds } from '../../core/units';
import { bold, cyan, dim, green, yellow } from '../../ui/colors';
import { logger } from '../../ui/logger';
import { isStructuredOutput, printStructured } from '../../ui/output';
import {
  collectRepeatable,
  extractGlobalFlags,
  initRuntimeContext,
  parseCleanupPolicyFlag,
  parseKeyValueFlags,
  parseNonNegativeInt,
  type ProgramDependencies,
} from '../context';

const VALID_LOG_POD_TYPES: readonly LogPodTypeFilter[] = [
  'runner',
  'initializer',
  'starter',
  'stopper',
];

function serializeStatusReport(report: StatusReport): Record<string, unknown> {
  return {
    name: report.name,
    namespace: report.namespace,
    stage: report.stage,
    parallelism: report.parallelism,
    user: report.user ?? null,
    script: report.script ?? null,
    profile: report.profile ?? null,
    stoppedBy: report.stoppedBy ?? null,
    createdAt: report.createdAt ?? null,
    ageSec: report.ageSec ?? null,
    pods: report.pods,
    warningEvents: report.warningEvents,
    activeVUs: report.activeVUs ?? null,
  };
}

export function registerLifecycleCommands(
  program: Command,
  deps: ProgramDependencies = {},
): void {
  // 1. k6ctl ls (alias: list)
  program
    .command('ls')
    .alias('list')
    .description('List k6ctl-managed TestRuns in the namespace (highlighting your own)')
    .helpGroup('Cluster Lifecycle:')
    .option('--mine', 'Show only TestRuns belonging to the current user')
    .option('--all-namespaces', 'List TestRuns across all namespaces')
    .option('--stage <stage>', 'Filter by TestRun stage (e.g. started, finished, error)')
    .option('--label <k=v>', 'Filter by Kubernetes label (repeatable)', collectRepeatable, [])
    .action(
      async (
        opts: {
          mine?: boolean;
          allNamespaces?: boolean;
          stage?: string;
          label?: string[];
        },
        cmd: Command,
      ) => {
        const globals = extractGlobalFlags(cmd);
        const labels = parseKeyValueFlags(opts.label, '--label');
        const ctx = initRuntimeContext(globals, deps);
        const client = ctx.createK8sClient();

        const runs = await listRuns(client, {
          namespace: ctx.config.namespace,
          allNamespaces: Boolean(opts.allNamespaces),
          mine: Boolean(opts.mine),
          currentUser: ctx.loadedConfig.user,
          stage: opts.stage,
          labels: Object.keys(labels).length > 0 ? labels : undefined,
        });

        if (isStructuredOutput(ctx.output)) {
          const items = runs.map((r) => ({
            name: r.name,
            namespace: r.namespace,
            stage: r.stage,
            parallelism: r.parallelism,
            user: r.user,
            isMine: r.isMine,
            script: r.script ?? null,
            scriptHash: r.scriptHash ?? null,
            profile: r.profile ?? null,
            stoppedBy: r.stoppedBy ?? null,
            createdAt: r.createdAt ?? null,
            ageSec: r.ageSec ?? null,
            labels: r.labels,
            annotations: r.annotations,
          }));
          printStructured(items, ctx.output, ctx.stdout);
          return;
        }

        ctx.stdout.write(
          `${formatRunListTable(runs, { allNamespaces: Boolean(opts.allNamespaces) })}\n`,
        );
      },
    );

  // 2. k6ctl status [run]
  program
    .command('status [run]')
    .description('Show detailed status, pods, warning events, and live VUs for a TestRun')
    .helpGroup('Cluster Lifecycle:')
    .option('-w, --watch', 'Continuously watch status updates until run finishes')
    .option('--wide', 'Show additional columns (node, CPU/memory requests and limits)')
    .action(
      async (
        runArg: string | undefined,
        opts: { watch?: boolean; wide?: boolean },
        cmd: Command,
      ) => {
        const globals = extractGlobalFlags(cmd);
        const ctx = initRuntimeContext(globals, deps);
        const client = ctx.createK8sClient();
        const namespace = ctx.config.namespace;

        const targetRun = await resolveTargetRun(client, {
          runArg,
          namespace,
          currentUser: ctx.loadedConfig.user,
        });

        const capabilities = await detectClusterCapabilities(client, namespace, {
          probeMetricsServer: false,
        });
        const kc = client.getKubeConfig();

        if (opts.watch) {
          if (isStructuredOutput(ctx.output)) {
            const fmt = ctx.output;
            await watchRunStatus(client, kc, {
              run: targetRun,
              namespace,
              capabilities,
              wide: Boolean(opts.wide),
              onUpdate(report) {
                printStructured(serializeStatusReport(report), fmt, ctx.stdout);
              },
            });
          } else {
            await watchRunStatus(client, kc, {
              run: targetRun,
              namespace,
              capabilities,
              wide: Boolean(opts.wide),
              stream: ctx.stdout,
            });
          }
          return;
        }

        const report = await collectRunStatus(client, kc, {
          run: targetRun,
          namespace,
          capabilities,
          wide: Boolean(opts.wide),
        });

        if (isStructuredOutput(ctx.output)) {
          printStructured(serializeStatusReport(report), ctx.output, ctx.stdout);
          return;
        }

        ctx.stdout.write(`${formatStatusReport(report, { wide: Boolean(opts.wide) })}\n`);
      },
    );

  // 3. k6ctl logs [run]
  program
    .command('logs [run]')
    .description('Fetch or stream logs from pods belonging to a TestRun')
    .helpGroup('Cluster Lifecycle:')
    .option('-f, --follow', 'Stream logs in real time and attach to newly created pods')
    .option('--tail <n>', 'Number of recent log lines to display per pod')
    .option('--since <dur>', 'Only show logs newer than a relative duration (e.g. 5m, 30s)')
    .option('--pod <name>', 'Filter logs to a specific pod name')
    .option('--type <role>', 'Filter by pod role (runner|initializer|starter|stopper)')
    .option('--runner <n>', 'Filter to a specific runner pod index (e.g. 1)')
    .option('--container <name>', 'Container name inside the pod')
    .option('--grep <regex>', 'Filter log lines matching a JavaScript regular expression')
    .option('--timestamps', 'Prefix log lines with Kubernetes timestamps')
    .action(
      async (
        runArg: string | undefined,
        opts: {
          follow?: boolean;
          tail?: string;
          since?: string;
          pod?: string;
          type?: string;
          runner?: string;
          container?: string;
          grep?: string;
          timestamps?: boolean;
        },
        cmd: Command,
      ) => {
        const globals = extractGlobalFlags(cmd);
        const tail = parseNonNegativeInt(opts.tail, '--tail');
        const sinceSeconds =
          opts.since !== undefined
            ? Math.max(1, Math.ceil(parseDurationToSeconds(opts.since)))
            : undefined;

        let typeFilter: LogPodTypeFilter | undefined;
        if (opts.type !== undefined) {
          const normalized = opts.type.trim().toLowerCase() as LogPodTypeFilter;
          if (!VALID_LOG_POD_TYPES.includes(normalized)) {
            throw new ValidationError(
              `Invalid --type value "${opts.type}". Expected one of: ${VALID_LOG_POD_TYPES.join(', ')}.`,
            );
          }
          typeFilter = normalized;
        }

        const ctx = initRuntimeContext(globals, deps);
        const client = ctx.createK8sClient();
        const namespace = ctx.config.namespace;

        const targetRun = await resolveTargetRun(client, {
          runArg,
          namespace,
          currentUser: ctx.loadedConfig.user,
        });

        const abortController = new AbortController();
        const onSigint = (): void => {
          abortController.abort();
        };

        if (opts.follow) {
          process.once('SIGINT', onSigint);
        }

        try {
          const result = await fetchOrStreamLogs(client, {
            runName: targetRun.metadata.name,
            namespace,
            follow: Boolean(opts.follow),
            tail,
            sinceSeconds,
            pod: opts.pod,
            type: typeFilter,
            runner: opts.runner,
            container: opts.container,
            grep: opts.grep,
            timestamps: Boolean(opts.timestamps),
            stdout: ctx.stdout,
            signal: abortController.signal,
          });

          if (!opts.follow && result.podsAttached.length === 0) {
            logger.warn(
              `No pods with readable logs matched filters for TestRun "${targetRun.metadata.name}" in namespace "${namespace}".`,
            );
          }
        } finally {
          if (opts.follow) {
            process.removeListener('SIGINT', onSigint);
          }
        }
      },
    );

  // 4. k6ctl wait [run]
  program
    .command('wait [run]')
    .description('Attach to an existing TestRun, wait for completion, and propagate its exit code')
    .helpGroup('Cluster Lifecycle:')
    .option('-f, --follow', 'Stream pod logs while waiting')
    .option('--timeout <dur>', 'Maximum wait timeout duration')
    .option('--cleanup <policy>', 'Cleanup policy after completion (on-success|always|never)')
    .option('--keep', 'Shortcut for --cleanup never')
    .option('--stop-on-interrupt', 'Stop the TestRun in cluster on SIGINT (Ctrl+C)')
    .option('--skip-hooks', 'Skip postRun hooks')
    .action(
      async (
        runArg: string | undefined,
        opts: {
          follow?: boolean;
          timeout?: string;
          cleanup?: string;
          keep?: boolean;
          stopOnInterrupt?: boolean;
          skipHooks?: boolean;
        },
        cmd: Command,
      ) => {
        const globals = extractGlobalFlags(cmd);
        const explicitCleanup = opts.keep ? 'never' : parseCleanupPolicyFlag(opts.cleanup);
        const timeoutSec =
          opts.timeout !== undefined ? parseDurationToSeconds(opts.timeout) : undefined;

        const ctx = initRuntimeContext(globals, deps);
        const client = ctx.createK8sClient();
        const namespace = ctx.config.namespace;

        const targetRun = await resolveTargetRun(client, {
          runArg,
          namespace,
          currentUser: ctx.loadedConfig.user,
        });

        const capabilities = await detectClusterCapabilities(client, namespace, {
          probeMetricsServer: true,
        });

        const cleanupPolicy = explicitCleanup ?? ctx.config.cleanupPolicy;
        const labels = targetRun.metadata.labels ?? {};
        const annotations = targetRun.metadata.annotations ?? {};

        const waitResult = await waitForRun(client, client.getKubeConfig(), {
          run: targetRun,
          namespace,
          capabilities,
          config: ctx.config,
          currentUser: ctx.loadedConfig.user,
          timeoutSec,
          cleanupPolicy,
          stopOnInterrupt: Boolean(opts.stopOnInterrupt),
          followLogs: Boolean(opts.follow),
          hooks: opts.skipHooks ? [] : ctx.config.hooks.postRun,
          hookContextBase: {
            scriptPath: annotations[ANNOTATION_SCRIPT_PATH] ?? '',
            namespace,
            parallelism: targetRun.spec?.parallelism ?? 1,
            profile: labels[LABEL_PROFILE] ?? (ctx.loadedConfig.activeProfiles.join(',') || 'default'),
          },
          historyStore: ctx.createHistoryStore(),
          codeHash: labels[LABEL_SCRIPT_HASH],
          optionsHash: annotations[ANNOTATION_OPTIONS_HASH],
          profileKey:
            labels[LABEL_PROFILE] ?? (ctx.loadedConfig.activeProfiles.join(',') || 'default'),
          scriptPath: annotations[ANNOTATION_SCRIPT_PATH],
          activeRunContext: ctx.config.context ?? client.getCurrentContext(),
          defaultWorkingDir: ctx.loadedConfig.configDir,
          outputStream: ctx.stderr,
          logsStream: isStructuredOutput(ctx.output) ? ctx.stderr : ctx.stdout,
        });

        if (isStructuredOutput(ctx.output)) {
          printStructured(waitResult, ctx.output, ctx.stdout);
        } else {
          ctx.stdout.write(`${formatRunSummary(waitResult)}\n`);
        }

        if (waitResult.exitCode !== ExitCode.OK) {
          throw new RunExecutionError(
            waitResult.failureReason ??
              `TestRun "${waitResult.runName}" exited with code ${waitResult.exitCode}.`,
            waitResult.exitCode,
            { alreadyReported: true },
          );
        }
      },
    );

  // 5. k6ctl stop [run]
  program
    .command('stop [run]')
    .description('Stop a running TestRun gracefully via k6 REST API or forcefully via --force')
    .helpGroup('Cluster Lifecycle:')
    .option('--force', 'Delete runner Jobs directly instead of graceful REST API stop')
    .action(
      async (runArg: string | undefined, opts: { force?: boolean }, cmd: Command) => {
        const globals = extractGlobalFlags(cmd);
        const ctx = initRuntimeContext(globals, deps);
        const client = ctx.createK8sClient();
        const namespace = ctx.config.namespace;

        const targetRun = await resolveTargetRun(client, {
          runArg,
          namespace,
          currentUser: ctx.loadedConfig.user,
        });

        await confirmOtherUserRun(targetRun, ctx.loadedConfig.user, 'stop', ctx.yes);

        const capabilities = opts.force
          ? undefined
          : await detectClusterCapabilities(client, namespace, { probeMetricsServer: false });

        const result = await stopRun(client, client.getKubeConfig(), {
          run: targetRun,
          namespace,
          currentUser: ctx.loadedConfig.user,
          force: Boolean(opts.force),
          capabilities,
        });

        if (isStructuredOutput(ctx.output)) {
          printStructured(result, ctx.output, ctx.stdout);
          return;
        }

        if (result.mode === 'graceful') {
          ctx.stdout.write(
            `${green('✔')} Sent graceful stop to ${result.stoppedRunners.length} runner pod(s) of ${bold(result.runName)} ${dim(`(namespace: ${result.namespace}, stopped-by: ${result.stoppedBy})`)}\n`,
          );
        } else {
          const fallbackNote = result.fallbackUsed ? ' (fallback)' : '';
          ctx.stdout.write(
            `${yellow('✔')} Force-stopped ${bold(result.runName)}${fallbackNote}: deleted ${result.deletedJobs.length} runner Job(s) ${dim(`(namespace: ${result.namespace}, stopped-by: ${result.stoppedBy})`)}\n`,
          );
        }
      },
    );

  // 6. k6ctl rm [run...] (alias: delete)
  program
    .command('rm [run...]')
    .alias('delete')
    .description('Delete TestRuns and their associated resources (ConfigMap, PVC, ephemeral Secret)')
    .helpGroup('Cluster Lifecycle:')
    .option('--finished', 'Delete all finished or errored k6ctl TestRuns in the namespace')
    .option('--older-than <dur>', 'Delete k6ctl TestRuns older than the given duration (e.g. 24h, 7d)')
    .option('--all', 'Delete ALL resources managed by k6ctl in the namespace')
    .option('--keep-script', 'Preserve associated script ConfigMap/PVC (removes ownerReferences first)')
    .action(
      async (
        runArgs: string[],
        opts: {
          finished?: boolean;
          olderThan?: string;
          all?: boolean;
          keepScript?: boolean;
        },
        cmd: Command,
      ) => {
        const globals = extractGlobalFlags(cmd);
        const olderThanSec =
          opts.olderThan !== undefined ? parseDurationToSeconds(opts.olderThan) : undefined;

        const ctx = initRuntimeContext(globals, deps);
        const client = ctx.createK8sClient();
        const namespace = ctx.config.namespace;

        const result = await removeRuns(client, {
          runArgs,
          namespace,
          currentUser: ctx.loadedConfig.user,
          finished: Boolean(opts.finished),
          olderThanSec,
          all: Boolean(opts.all),
          keepScript: Boolean(opts.keepScript),
          yes: ctx.yes,
        });

        if (isStructuredOutput(ctx.output)) {
          printStructured(result, ctx.output, ctx.stdout);
          return;
        }

        const totalOrphans =
          result.deletedOrphans.configMaps.length +
          result.deletedOrphans.pvcs.length +
          result.deletedOrphans.secrets.length +
          result.deletedOrphans.pods.length;

        if (result.deletedRuns.length === 0 && totalOrphans === 0) {
          ctx.stdout.write(`${yellow('ℹ')} No matching TestRuns or managed resources found to delete.\n`);
          return;
        }

        for (const entry of result.deletedRuns) {
          const keptNote = entry.preservedScript
            ? ` ${dim(`(kept ${entry.preservedScript.kind}/${entry.preservedScript.name})`)}`
            : '';
          ctx.stdout.write(
            `${green('✔')} Deleted TestRun ${bold(entry.name)} in ${cyan(entry.namespace)}${keptNote}\n`,
          );
        }

        if (totalOrphans > 0) {
          const orphanParts: string[] = [];
          if (result.deletedOrphans.configMaps.length > 0) {
            orphanParts.push(`${result.deletedOrphans.configMaps.length} ConfigMap(s)`);
          }
          if (result.deletedOrphans.pvcs.length > 0) {
            orphanParts.push(`${result.deletedOrphans.pvcs.length} PVC(s)`);
          }
          if (result.deletedOrphans.secrets.length > 0) {
            orphanParts.push(`${result.deletedOrphans.secrets.length} Secret(s)`);
          }
          if (result.deletedOrphans.pods.length > 0) {
            orphanParts.push(`${result.deletedOrphans.pods.length} Pod(s)`);
          }
          ctx.stdout.write(`${green('✔')} Removed orphan resources: ${orphanParts.join(', ')}\n`);
        }
      },
    );
}
