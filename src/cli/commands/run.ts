import yaml from 'js-yaml';
import type { Command } from 'commander';
import {
  ClusterError,
  ExitCode,
  RunExecutionError,
  ValidationError,
} from '../../core/errors';
import { detectClusterCapabilities } from '../../core/k8s/capabilities';
import type { K8sClient } from '../../core/k8s/client';
import { redactManifests } from '../../core/k8s/manifestBuilder';
import type { ClusterCapabilities } from '../../core/k8s/types';
import {
  executeCalibrate,
  executeRun,
  prepareRunPlan,
} from '../../core/runs/deploy';
import { formatPlanTable, formatRunSummary } from '../../core/runs/planFormatter';
import type { CalibrateResult, PlanRenderData } from '../../core/runs/types';
import { formatBytesToK8sMemory, formatDuration } from '../../core/units';
import { bold, cyan, dim, green, yellow } from '../../ui/colors';
import { logger } from '../../ui/logger';
import { isStructuredOutput, printStructured, type OutputFormat } from '../../ui/output';
import { renderTable } from '../../ui/table';
import {
  collectRepeatable,
  extractGlobalFlags,
  extractPassthroughArgs,
  initRuntimeContext,
  parseCleanupPolicyFlag,
  parseKeyValueFlags,
  parseParallelismFlag,
  parsePositiveNumber,
  type ProgramDependencies,
} from '../context';

interface CommonPlanFlags {
  env?: string[];
  envFile?: string;
  envAtBuild?: boolean;
  parallelism?: string;
  smart?: boolean;
  scale?: string;
  maxDuration?: string;
  tolerance?: string;
  iterationDuration?: string;
  image?: string;
  name?: string;
  label?: string[];
  tag?: string[];
  dir?: string;
}

interface RunCommandFlags extends CommonPlanFlags {
  wait?: boolean;
  follow?: boolean;
  envSecret?: boolean;
  timeout?: string;
  cleanup?: string;
  keep?: boolean;
  stopOnInterrupt?: boolean;
  dryRun?: boolean;
  skipHooks?: boolean;
}

interface PlanCommandFlags extends CommonPlanFlags {
  offline?: boolean;
}

interface RenderCommandFlags extends CommonPlanFlags {
  envSecret?: boolean;
  cleanup?: string;
  keep?: boolean;
  redact?: boolean;
}

interface CalibrateCommandFlags {
  rate?: string;
  fraction?: string;
  duration?: string;
  env?: string[];
  envFile?: string;
  envSecret?: boolean;
  envAtBuild?: boolean;
  image?: string;
  name?: string;
  label?: string[];
  tag?: string[];
  timeout?: string;
  stopOnInterrupt?: boolean;
  dir?: string;
}

function parseToleranceFlag(raw?: string): number | undefined {
  const num = parsePositiveNumber(raw, '--tolerance');
  if (num !== undefined && num < 1) {
    throw new ValidationError(`Invalid --tolerance value "${raw}": must be >= 1.`);
  }
  return num;
}

function resolveSmartAndParallelism(
  cmd: Command,
  opts: { smart?: boolean; parallelism?: string },
  defaultSmartOnWhenUnset: boolean,
): { smart?: boolean; parallelism?: number | 'auto' } {
  const parallelism = parseParallelismFlag(opts.parallelism);
  const smartExplicit = cmd.getOptionValueSource('smart') === 'cli';

  if (smartExplicit && opts.smart === false && parallelism === 'auto') {
    throw new ValidationError('Cannot combine --no-smart with --parallelism auto.');
  }

  let smart: boolean | undefined;
  if (smartExplicit) {
    smart = Boolean(opts.smart);
  } else if (parallelism === 'auto') {
    smart = true;
  } else if (defaultSmartOnWhenUnset) {
    smart = true;
  } else {
    smart = undefined;
  }

  return { smart, parallelism };
}

function collectManifestList(planData: PlanRenderData): Array<Record<string, unknown>> {
  const manifests: Array<Record<string, unknown>> = [];
  if (planData.manifestResult.secretManifest) {
    manifests.push(planData.manifestResult.secretManifest as unknown as Record<string, unknown>);
  }
  manifests.push(planData.manifestResult.manifest as unknown as Record<string, unknown>);
  return manifests;
}

function writeManifests(
  manifests: ReadonlyArray<Record<string, unknown>>,
  outputFormat: OutputFormat,
  stdout: NodeJS.WritableStream,
): void {
  if (outputFormat === 'json') {
    printStructured(manifests.length === 1 ? manifests[0] : manifests, 'json', stdout);
    return;
  }

  const docs = manifests.map((doc) =>
    yaml.dump(doc, { noRefs: true, lineWidth: -1, sortKeys: false }).trimEnd(),
  );
  stdout.write(`${docs.join('\n---\n')}\n`);
}

function formatCalibrateReport(result: CalibrateResult): string {
  const lines: string[] = [];
  lines.push(
    `${green('✔')} Calibration ${bold(result.runName)} finished ${dim(`(${formatDuration(result.durationSec)}, code-hash: ${result.codeHash}, profile: ${result.profileKey})`)}`,
  );
  lines.push('');

  const headers = ['SCENARIO', 'AVG', 'P50', 'P95', 'P99', 'SAMPLES', 'RATE', 'DROPPED'];
  const rows = Object.entries(result.scenarios).map(([name, s]) => [
    name,
    formatDuration(s.avgSec),
    formatDuration(s.p50Sec),
    formatDuration(s.p95Sec),
    s.p99Sec !== undefined ? formatDuration(s.p99Sec) : '-',
    String(s.samples),
    s.rate !== undefined ? `${Math.round(s.rate * 10) / 10}/s` : '-',
    String(s.dropped ?? 0),
  ]);

  lines.push(
    renderTable(headers, rows, {
      align: ['left', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
    }),
  );

  if (result.podMetrics) {
    const pm = result.podMetrics;
    const parts: string[] = [];
    if (pm.peakCpuCores !== undefined) parts.push(`peak CPU: ${pm.peakCpuCores} cores`);
    if (pm.peakMemoryBytes !== undefined) {
      parts.push(`peak RAM: ${formatBytesToK8sMemory(pm.peakMemoryBytes)}`);
    }
    if (pm.memoryBytesPerVU !== undefined) {
      parts.push(`mem/VU: ${formatBytesToK8sMemory(pm.memoryBytesPerVU)}`);
    }
    if (pm.cpuCoresPerIterPerSec !== undefined) {
      parts.push(`CPU/(iter/s): ${pm.cpuCoresPerIterPerSec} cores`);
    }
    if (parts.length > 0) {
      lines.push('');
      lines.push(`Pod metrics (metrics-server): ${cyan(parts.join(' · '))}`);
    }
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('Avisos:');
    for (const w of result.warnings) {
      lines.push(`  ${yellow('⚠')} ${w}`);
    }
  }

  lines.push('');
  lines.push(
    dim(
      `Saved to local history (${result.historyRecord?.id ?? result.codeHash}). Next \`k6ctl plan\` / \`k6ctl run --smart\` will use it.`,
    ),
  );

  return lines.join('\n');
}

export function registerRunCommands(program: Command, deps: ProgramDependencies = {}): void {
  // 1. k6ctl run [script]
  program
    .command('run [script]')
    .description('Deploy a k6 TestRun to Kubernetes (and optionally wait/follow logs)')
    .allowExcessArguments(true)
    .option('-w, --wait', 'Wait for TestRun completion and return k6/runner exit code')
    .option('-f, --follow', 'Follow runner logs in real time (implies --wait)')
    .option('-e, --env <KEY=VAL>', 'Environment variable for runners (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-secret', 'Inject literal env vars via an ephemeral Kubernetes Secret')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive (sanitized before upload)')
    .option('--parallelism <n|auto>', 'Number of runner pods or "auto" (enables Smart v2)')
    .option('--smart', 'Enable Smart v2 calculation (VUs, pods, optional sizing)')
    .option('--no-smart', 'Disable Smart v2 even when enabled in config/profile')
    .option('--scale <factor>', 'Multiply scenario rates/targets/VUs by a positive factor')
    .option('--max-duration <dur>', 'Cap total duration across script scenarios')
    .option('--tolerance <x>', 'SUT degradation tolerance multiplier for Smart v2 (>= 1)')
    .option('--iteration-duration <spec>', 'Explicit iteration duration (e.g. "2s" or "browse=1.5s,checkout=3s")')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit TestRun name (DNS-1123, max 45 chars)')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag passed as --tag k=v (repeatable)', collectRepeatable, [])
    .option('--timeout <dur>', 'Override --wait timeout duration')
    .option('--cleanup <policy>', 'Cleanup policy after --wait (on-success|always|never)')
    .option('--keep', 'Shortcut for --cleanup never')
    .option('--stop-on-interrupt', 'Stop the TestRun in cluster on SIGINT (Ctrl+C) during --wait')
    .option('--dry-run', 'Render manifests without applying anything to the cluster')
    .option('--skip-hooks', 'Skip preRun and postRun hooks')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .action(async (rawScript: string | undefined, opts: RunCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const { scriptArg, extraArgs } = extractPassthroughArgs(cmd, rawScript);
      const { smart, parallelism } = resolveSmartAndParallelism(cmd, opts, false);

      const scale = parsePositiveNumber(opts.scale, '--scale');
      const tolerance = parseToleranceFlag(opts.tolerance);
      const cleanupPolicy = opts.keep ? 'never' : parseCleanupPolicyFlag(opts.cleanup);
      const extraLabels = parseKeyValueFlags(opts.label, '--label');
      const tags = parseKeyValueFlags(opts.tag, '--tag');

      const ctx = initRuntimeContext(globals, deps);
      const isDryRun = Boolean(opts.dryRun);
      const client = isDryRun ? undefined : ctx.createK8sClient();

      const result = await executeRun({
        scriptArg,
        dir: opts.dir,
        cwd: ctx.cwd,
        loadedConfig: ctx.loadedConfig,
        client,
        historyStore: ctx.createHistoryStore(),
        runName: opts.name,
        envFile: opts.envFile,
        envFlags: opts.env,
        envAtBuild: Boolean(opts.envAtBuild),
        envSecret: opts.envSecret ? true : undefined,
        parallelism,
        smart,
        scale,
        maxDuration: opts.maxDuration,
        tolerance,
        iterationDuration: opts.iterationDuration,
        image: opts.image,
        extraLabels,
        tags,
        extraArgs,
        timeout: opts.timeout,
        cleanupPolicy,
        stopOnInterrupt: Boolean(opts.stopOnInterrupt),
        wait: Boolean(opts.wait),
        follow: Boolean(opts.follow),
        dryRun: isDryRun,
        skipHooks: Boolean(opts.skipHooks),
        yes: ctx.yes,
        k6ctlVersion: ctx.version,
        evaluateCapacity: !isDryRun,
        outputStream: ctx.stderr,
      });

      if (result.dryRun) {
        for (const w of result.planData.warnings) {
          logger.warn(w);
        }
        const manifests = collectManifestList(result.planData);
        writeManifests(manifests, ctx.output, ctx.stdout);
        return;
      }

      if (result.waitResult) {
        if (isStructuredOutput(ctx.output)) {
          printStructured(result.waitResult, ctx.output, ctx.stdout);
        } else {
          ctx.stdout.write(`${formatRunSummary(result.waitResult)}\n`);
        }

        if (result.waitResult.exitCode !== ExitCode.OK) {
          throw new RunExecutionError(
            result.waitResult.failureReason ??
              `TestRun "${result.waitResult.runName}" exited with code ${result.waitResult.exitCode}.`,
            result.waitResult.exitCode,
            { alreadyReported: true },
          );
        }
        return;
      }

      const deploySummary = {
        runName: result.planData.runName,
        namespace: result.planData.namespace,
        parallelism: result.planData.plan.parallelism,
        storageStrategy: result.planData.storageStrategy,
        script: result.planData.scriptName,
        codeHash: result.planData.codeHash,
        smartEnabled: result.planData.plan.smartEnabled,
        stage: result.createdRun?.status?.stage ?? 'initialization',
        warnings: result.planData.warnings,
      };

      if (isStructuredOutput(ctx.output)) {
        printStructured(deploySummary, ctx.output, ctx.stdout);
        return;
      }

      ctx.stdout.write(
        `${green('✔')} Deployed TestRun ${bold(deploySummary.runName)} in namespace ${cyan(deploySummary.namespace)} ${dim(`(parallelism: ${deploySummary.parallelism}, storage: ${deploySummary.storageStrategy})`)}\n`,
      );
      if (result.planData.warnings.length > 0) {
        for (const w of result.planData.warnings) {
          ctx.stdout.write(`  ${yellow('⚠')} ${w}\n`);
        }
      }
      ctx.stdout.write(
        `\nNext steps:\n` +
          `  Status: k6ctl status ${deploySummary.runName} -n ${deploySummary.namespace}\n` +
          `  Logs:   k6ctl logs ${deploySummary.runName} -n ${deploySummary.namespace} -f\n` +
          `  Wait:   k6ctl wait ${deploySummary.runName} -n ${deploySummary.namespace}\n` +
          `  Stop:   k6ctl stop ${deploySummary.runName} -n ${deploySummary.namespace}\n`,
      );
    });

  // 2. k6ctl plan [script]
  program
    .command('plan [script]')
    .description('Calculate and display the Smart v2 execution plan without deploying')
    .option('-e, --env <KEY=VAL>', 'Environment variable (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive')
    .option('--parallelism <n|auto>', 'Number of runner pods or "auto"')
    .option('--smart', 'Enable Smart v2 calculation (default for plan)')
    .option('--no-smart', 'Disable Smart v2 calculation')
    .option('--scale <factor>', 'Multiply scenario rates/targets/VUs by a positive factor')
    .option('--max-duration <dur>', 'Cap total duration across script scenarios')
    .option('--tolerance <x>', 'SUT degradation tolerance multiplier (>= 1)')
    .option('--iteration-duration <spec>', 'Explicit iteration duration (e.g. "2s" or "browse=1.5s")')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit TestRun name (DNS-1123, max 45 chars)')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag (repeatable)', collectRepeatable, [])
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .option('--offline', 'Skip cluster connectivity and capacity evaluation')
    .action(async (scriptArg: string | undefined, opts: PlanCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const { smart, parallelism } = resolveSmartAndParallelism(cmd, opts, true);

      const scale = parsePositiveNumber(opts.scale, '--scale');
      const tolerance = parseToleranceFlag(opts.tolerance);
      const extraLabels = parseKeyValueFlags(opts.label, '--label');
      const tags = parseKeyValueFlags(opts.tag, '--tag');

      const ctx = initRuntimeContext(globals, deps);

      // Try cluster connectivity for capacity check unless --offline; degrade with warning on failure
      let client: K8sClient | undefined;
      let capabilities: Partial<ClusterCapabilities> | undefined;
      const clusterWarnings: string[] = [];

      if (!opts.offline) {
        try {
          const candidate = ctx.createK8sClient();
          const server = candidate.getClusterServer();
          if (!server) {
            const msg =
              'No Kubernetes cluster configured in kubeconfig; running plan without cluster capacity check.';
            clusterWarnings.push(msg);
            logger.warn(msg);
          } else {
            const detected = await detectClusterCapabilities(candidate, ctx.config.namespace, {
              probeMetricsServer: false,
            });
            const anyTrue = Object.values(detected).some(Boolean);
            if (!anyTrue) {
              try {
                await candidate.listTestRuns(ctx.config.namespace, undefined, { limit: 1 });
                client = candidate;
                capabilities = detected;
              } catch (probeErr) {
                const msg = `Could not connect to cluster (${probeErr instanceof Error ? probeErr.message : String(probeErr)}); showing offline plan without capacity check.`;
                clusterWarnings.push(msg);
                logger.warn(msg);
              }
            } else {
              client = candidate;
              capabilities = detected;
            }
          }
        } catch (err) {
          const msg = `Could not connect to cluster (${err instanceof Error ? err.message : String(err)}); showing offline plan without capacity check.`;
          clusterWarnings.push(msg);
          logger.warn(msg);
        }
      }

      const planOpts = {
        scriptArg,
        dir: opts.dir,
        cwd: ctx.cwd,
        loadedConfig: ctx.loadedConfig,
        historyStore: ctx.createHistoryStore(),
        runName: opts.name,
        envFile: opts.envFile,
        envFlags: opts.env,
        envAtBuild: Boolean(opts.envAtBuild),
        parallelism,
        smart,
        scale,
        maxDuration: opts.maxDuration,
        tolerance,
        iterationDuration: opts.iterationDuration,
        image: opts.image,
        extraLabels,
        tags,
        k6ctlVersion: ctx.version,
      };

      let planData: PlanRenderData;
      try {
        planData = await prepareRunPlan({
          ...planOpts,
          client,
          capabilities,
          evaluateCapacity: Boolean(client),
        });
      } catch (err) {
        if (client && err instanceof ClusterError) {
          const msg = `Cluster capacity evaluation failed (${err.message}); falling back to offline plan.`;
          clusterWarnings.push(msg);
          logger.warn(msg);
          planData = await prepareRunPlan({
            ...planOpts,
            client: undefined,
            evaluateCapacity: false,
          });
        } else {
          throw err;
        }
      }

      if (clusterWarnings.length > 0) {
        planData = {
          ...planData,
          warnings: [...planData.warnings, ...clusterWarnings],
        };
      }

      if (isStructuredOutput(ctx.output)) {
        const structured = {
          runName: planData.runName,
          namespace: planData.namespace,
          context: planData.context,
          scriptPath: planData.scriptPath,
          scriptName: planData.scriptName,
          codeHash: planData.codeHash,
          optionsHash: planData.optionsHash,
          profiles: planData.profiles,
          storageStrategy: planData.storageStrategy,
          plan: planData.plan,
          capacity: planData.capacity ?? null,
          historySource: planData.historySourceInfo ?? null,
          warnings: Array.from(
            new Set([
              ...planData.plan.warnings.map((w) => w.message),
              ...(planData.capacity?.warnings ?? []),
              ...planData.warnings,
            ]),
          ),
        };
        printStructured(structured, ctx.output, ctx.stdout);
        return;
      }

      ctx.stdout.write(`${formatPlanTable(planData)}\n`);
    });

  // 3. k6ctl render [script]
  program
    .command('render [script]')
    .description('Render TestRun (and optional Secret) manifests without applying to the cluster')
    .allowExcessArguments(true)
    .option('-e, --env <KEY=VAL>', 'Environment variable (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-secret', 'Inject literal env vars via an ephemeral Kubernetes Secret')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive')
    .option('--parallelism <n|auto>', 'Number of runner pods or "auto"')
    .option('--smart', 'Enable Smart v2 calculation')
    .option('--no-smart', 'Disable Smart v2 even when enabled in config/profile')
    .option('--scale <factor>', 'Multiply scenario rates/targets/VUs by a positive factor')
    .option('--max-duration <dur>', 'Cap total duration across script scenarios')
    .option('--tolerance <x>', 'SUT degradation tolerance multiplier (>= 1)')
    .option('--iteration-duration <spec>', 'Explicit iteration duration')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit TestRun name (DNS-1123, max 45 chars)')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag (repeatable)', collectRepeatable, [])
    .option('--cleanup <policy>', 'Cleanup policy annotation (on-success|always|never)')
    .option('--keep', 'Shortcut for --cleanup never')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .option('--redact', 'Redact sensitive env/Secret values in rendered manifests')
    .action(async (rawScript: string | undefined, opts: RenderCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const { scriptArg, extraArgs } = extractPassthroughArgs(cmd, rawScript);
      const { smart, parallelism } = resolveSmartAndParallelism(cmd, opts, false);

      const scale = parsePositiveNumber(opts.scale, '--scale');
      const tolerance = parseToleranceFlag(opts.tolerance);
      const cleanupPolicy = opts.keep ? 'never' : parseCleanupPolicyFlag(opts.cleanup);
      const extraLabels = parseKeyValueFlags(opts.label, '--label');
      const tags = parseKeyValueFlags(opts.tag, '--tag');

      const ctx = initRuntimeContext(globals, deps);

      const planData = await prepareRunPlan({
        scriptArg,
        dir: opts.dir,
        cwd: ctx.cwd,
        loadedConfig: ctx.loadedConfig,
        client: undefined,
        historyStore: ctx.createHistoryStore(),
        runName: opts.name,
        envFile: opts.envFile,
        envFlags: opts.env,
        envAtBuild: Boolean(opts.envAtBuild),
        envSecret: opts.envSecret ? true : undefined,
        parallelism,
        smart,
        scale,
        maxDuration: opts.maxDuration,
        tolerance,
        iterationDuration: opts.iterationDuration,
        image: opts.image,
        extraLabels,
        tags,
        extraArgs,
        cleanupPolicy,
        k6ctlVersion: ctx.version,
        evaluateCapacity: false,
      });

      for (const w of planData.warnings) {
        logger.warn(w);
      }

      let manifests = collectManifestList(planData);
      if (opts.redact) {
        const sensitiveValues = Object.values(planData.resolvedEnv.entries)
          .filter((e) => e.sensitive && e.kind === 'literal' && e.value)
          .map((e) => e.value!);
        manifests = redactManifests(manifests, sensitiveValues);
      }

      writeManifests(manifests, ctx.output, ctx.stdout);
    });

  // 4. k6ctl calibrate [script]
  program
    .command('calibrate [script]')
    .description('Run a short single-pod calibration test to measure iteration durations for Smart v2')
    .option('--rate <n>', 'Explicit calibration arrival rate (iterations/s)')
    .option('--fraction <f>', 'Fraction of target arrival rate to calibrate with (default: 0.05)')
    .option('--duration <dur>', 'Calibration duration (default: 60s; recommended >= 45s)')
    .option('-e, --env <KEY=VAL>', 'Environment variable (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-secret', 'Inject literal env vars via an ephemeral Kubernetes Secret')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit calibration TestRun name')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag (repeatable)', collectRepeatable, [])
    .option('--timeout <dur>', 'Override wait timeout duration')
    .option('--stop-on-interrupt', 'Stop calibration run on SIGINT (default: true)')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .action(async (scriptArg: string | undefined, opts: CalibrateCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const rate = parsePositiveNumber(opts.rate, '--rate');
      const fraction = parsePositiveNumber(opts.fraction, '--fraction');
      if (fraction !== undefined && fraction > 1) {
        throw new ValidationError(`Invalid --fraction value "${opts.fraction}": must be in (0, 1].`);
      }

      const extraLabels = parseKeyValueFlags(opts.label, '--label');
      const tags = parseKeyValueFlags(opts.tag, '--tag');

      const ctx = initRuntimeContext(globals, deps);
      const client = ctx.createK8sClient();

      const result = await executeCalibrate({
        scriptArg,
        dir: opts.dir,
        cwd: ctx.cwd,
        loadedConfig: ctx.loadedConfig,
        client,
        historyStore: ctx.createHistoryStore(),
        rate,
        fraction,
        duration: opts.duration,
        envFile: opts.envFile,
        envFlags: opts.env,
        envAtBuild: Boolean(opts.envAtBuild),
        envSecret: opts.envSecret ? true : undefined,
        image: opts.image,
        runName: opts.name,
        extraLabels,
        tags,
        timeout: opts.timeout,
        stopOnInterrupt: opts.stopOnInterrupt ?? true,
        yes: ctx.yes,
        k6ctlVersion: ctx.version,
        outputStream: ctx.stderr,
      });

      if (isStructuredOutput(ctx.output)) {
        printStructured(result, ctx.output, ctx.stdout);
        return;
      }

      ctx.stdout.write(`${formatCalibrateReport(result)}\n`);
    });
}
