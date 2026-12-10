import type { Command } from 'commander';
import { ValidationError } from '../../core/errors';
import type { K8sClient } from '../../core/k8s/client';
import { executeCalibrate, executeRun, prepareRunPlan } from '../../core/runs/deploy';
import { formatPlanTable } from '../../core/runs/planFormatter';
import type { CalibrateResult, PlanRenderData } from '../../core/runs/types';
import { formatBytesToK8sMemory, formatDuration } from '../../core/units';
import { bold, cyan, dim, green, yellow } from '../../ui/colors';
import { logger } from '../../ui/logger';
import { isStructuredOutput, printStructured } from '../../ui/output';
import { renderTable } from '../../ui/table';
import { PhaseTimer } from '../../ui/timing';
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
import { registerHistoryCommand } from './history';
import { handleRunResult, parseToleranceFlag } from './run';

interface AutoCommonFlags {
  env?: string[];
  envFile?: string;
  envAtBuild?: boolean;
  parallelism?: string;
  scale?: string;
  maxDuration?: string;
  tolerance?: string;
  iterationDuration?: string;
  image?: string;
  name?: string;
  label?: string[];
  tag?: string[];
  dir?: string;
  skipBuild?: boolean;
}

interface AutoRunCommandFlags extends AutoCommonFlags {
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

interface AutoPlanCommandFlags extends AutoCommonFlags {
  offline?: boolean;
}

interface AutoCalibrateCommandFlags {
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
  skipBuild?: boolean;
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
    lines.push('Warnings:');
    for (const w of result.warnings) {
      lines.push(`  ${yellow('⚠')} ${w}`);
    }
  }

  lines.push('');
  lines.push(
    dim(
      `Saved to local history (${result.historyRecord?.id ?? result.codeHash}). Next \`k6ctl auto plan\` / \`k6ctl auto run\` will use it.`,
    ),
  );

  return lines.join('\n');
}

export function registerAutoCommand(program: Command, deps: ProgramDependencies = {}): void {
  const autoCmd = program
    .command('auto')
    .description('Automatic VU, pod, and resource sizing (calibrate -> plan -> run)')
    .helpGroup('Auto-sizing:')
    .addHelpText(
      'after',
      `\nWorkflow:\n` +
        `  1. k6ctl auto calibrate <script>   Measure real iteration latencies on 1 pod\n` +
        `  2. k6ctl auto plan <script>        Preview calculated VUs, pods, and cluster capacity\n` +
        `  3. k6ctl auto run <script> -w      Deploy with auto-sizing and report efficiency\n` +
        `  4. k6ctl auto history ls           Inspect, export, or clean calibration/run history\n\n` +
        `Examples:\n` +
        `  $ k6ctl auto plan checkout.js -P preprod\n` +
        `  $ k6ctl auto run checkout.js -P preprod -w\n` +
        `  $ k6ctl auto run checkout.js --tolerance 4 --parallelism 6 --dry-run\n`,
    );

  // 1. k6ctl auto run [script]
  autoCmd
    .command('run [script]')
    .description('Deploy a k6 TestRun with automatic VU, pod, and resource sizing')
    .allowExcessArguments(true)
    .optionsGroup('Auto-sizing Options:')
    .option('--tolerance <x>', 'SUT degradation tolerance multiplier (>= 1)')
    .option(
      '--iteration-duration <spec>',
      'Explicit iteration duration (e.g. "2s" or "browse=1.5s,checkout=3s")',
    )
    .option('--parallelism <n>', 'Optional fixed pod count override (positive integer >= 1)')
    .option('--scale <factor>', 'Multiply scenario rates/targets/VUs by a positive factor')
    .option('--max-duration <dur>', 'Cap total duration across script scenarios')
    .optionsGroup('Execution & Lifecycle Options:')
    .option('-w, --wait', 'Wait for TestRun completion and return k6/runner exit code')
    .option('-f, --follow', 'Follow runner logs in real time (implies --wait)')
    .option('--timeout <dur>', 'Override --wait timeout duration')
    .option('--cleanup <policy>', 'Cleanup policy after --wait (on-success|always|never)')
    .option('--keep', 'Shortcut for --cleanup never')
    .option('--stop-on-interrupt', 'Stop the TestRun in cluster on SIGINT (Ctrl+C) during --wait')
    .option('--dry-run', 'Render auto-sized manifests without applying anything to the cluster')
    .option('--skip-hooks', 'Skip preRun and postRun hooks')
    .option('--skip-build', 'Skip script.buildCommand before script discovery/inspection')
    .optionsGroup('Environment & Script Options:')
    .option('-e, --env <KEY=VAL>', 'Environment variable for runners (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-secret', 'Inject literal env vars via an ephemeral Kubernetes Secret')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive (sanitized before upload)')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .optionsGroup('Overrides & Metadata Options:')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit TestRun name (DNS-1123, max 45 chars)')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag passed as --tag k=v (repeatable)', collectRepeatable, [])
    .addHelpText(
      'after',
      `\nExamples:\n` +
        `  $ k6ctl auto run checkout.js -P preprod -w\n` +
        `  $ k6ctl auto run checkout.js --iteration-duration 2s --tolerance 4 -w\n` +
        `  $ k6ctl auto run checkout.js --parallelism 4 --dry-run -o yaml\n` +
        `  $ k6ctl auto run checkout.js -w -- --http-debug\n`,
    )
    .action(async (rawScript: string | undefined, opts: AutoRunCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const { scriptArg, extraArgs } = extractPassthroughArgs(cmd, rawScript);
      const parallelism = parseParallelismFlag(opts.parallelism);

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
        smart: true,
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
        skipBuild: Boolean(opts.skipBuild),
        yes: ctx.yes,
        k6ctlVersion: ctx.version,
        evaluateCapacity: !isDryRun,
        outputStream: ctx.stderr,
      });

      handleRunResult(result, ctx);
    });

  // 2. k6ctl auto plan [script]
  autoCmd
    .command('plan [script]')
    .description('Calculate and display the auto-sizing execution plan without deploying')
    .optionsGroup('Auto-sizing Options:')
    .option('--tolerance <x>', 'SUT degradation tolerance multiplier (>= 1)')
    .option('--iteration-duration <spec>', 'Explicit iteration duration (e.g. "2s" or "browse=1.5s")')
    .option('--parallelism <n>', 'Optional fixed pod count override (positive integer >= 1)')
    .option('--scale <factor>', 'Multiply scenario rates/targets/VUs by a positive factor')
    .option('--max-duration <dur>', 'Cap total duration across script scenarios')
    .option('--offline', 'Skip cluster connectivity and capacity evaluation')
    .optionsGroup('Environment & Script Options:')
    .option('-e, --env <KEY=VAL>', 'Environment variable (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .option('--skip-build', 'Skip script.buildCommand before script discovery/inspection')
    .optionsGroup('Overrides & Metadata Options:')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit TestRun name (DNS-1123, max 45 chars)')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag (repeatable)', collectRepeatable, [])
    .addHelpText(
      'after',
      `\nExamples:\n` +
        `  $ k6ctl auto plan checkout.js -P preprod\n` +
        `  $ k6ctl auto plan checkout.js --offline --iteration-duration 2s -o json\n`,
    )
    .action(async (scriptArg: string | undefined, opts: AutoPlanCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const parallelism = parseParallelismFlag(opts.parallelism);

      const scale = parsePositiveNumber(opts.scale, '--scale');
      const tolerance = parseToleranceFlag(opts.tolerance);
      const extraLabels = parseKeyValueFlags(opts.label, '--label');
      const tags = parseKeyValueFlags(opts.tag, '--tag');

      const ctx = initRuntimeContext(globals, deps);

      const timer = new PhaseTimer();

      // Prepare client unless --offline; K8s detection and capacity prefetch run in parallel inside prepareRunPlan
      let client: K8sClient | undefined;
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
            client = candidate;
          }
        } catch (err) {
          const msg = `Could not connect to cluster (${err instanceof Error ? err.message : String(err)}); showing offline plan without capacity check.`;
          clusterWarnings.push(msg);
          logger.warn(msg);
        }
      }

      let planData: PlanRenderData = await prepareRunPlan({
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
        parallelism,
        smart: true,
        scale,
        maxDuration: opts.maxDuration,
        tolerance,
        iterationDuration: opts.iterationDuration,
        image: opts.image,
        extraLabels,
        tags,
        skipBuild: Boolean(opts.skipBuild),
        k6ctlVersion: ctx.version,
        evaluateCapacity: Boolean(client),
        degradeOfflineOnClusterError: true,
        outputStream: ctx.stderr,
        timer,
      });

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

  // 3. k6ctl auto calibrate [script]
  autoCmd
    .command('calibrate [script]')
    .description('Run a short single-pod calibration test to measure iteration durations')
    .optionsGroup('Calibration Options:')
    .option('--rate <n>', 'Explicit calibration arrival rate (iterations/s)')
    .option('--fraction <f>', 'Fraction of target arrival rate to calibrate with (default: 0.05)')
    .option('--duration <dur>', 'Calibration duration (default: 60s; recommended >= 45s)')
    .option('--timeout <dur>', 'Override wait timeout duration')
    .option('--stop-on-interrupt', 'Stop calibration run on SIGINT (default: true)')
    .optionsGroup('Environment & Script Options:')
    .option('-e, --env <KEY=VAL>', 'Environment variable (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-secret', 'Inject literal env vars via an ephemeral Kubernetes Secret')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .option('--skip-build', 'Skip script.buildCommand before script discovery/inspection')
    .optionsGroup('Overrides & Metadata Options:')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit calibration TestRun name')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag (repeatable)', collectRepeatable, [])
    .addHelpText(
      'after',
      `\nExamples:\n` +
        `  $ k6ctl auto calibrate checkout.js -P preprod\n` +
        `  $ k6ctl auto calibrate checkout.js --fraction 0.1 --duration 60s -y\n`,
    )
    .action(async (scriptArg: string | undefined, opts: AutoCalibrateCommandFlags, cmd: Command) => {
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
        skipBuild: Boolean(opts.skipBuild),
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

  // 4. k6ctl auto history [ls|show|rm|export|import]
  registerHistoryCommand(autoCmd, deps);
}
