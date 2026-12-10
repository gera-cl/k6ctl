import yaml from 'js-yaml';
import type { Command } from 'commander';
import { ExitCode, RunExecutionError, ValidationError } from '../../core/errors';
import { redactManifests } from '../../core/k8s/manifestBuilder';
import { executeRun, prepareRunPlan } from '../../core/runs/deploy';
import { formatRunSummary } from '../../core/runs/planFormatter';
import type { DeployRunResult, PlanRenderData } from '../../core/runs/types';
import { bold, cyan, dim, green, yellow } from '../../ui/colors';
import { logger } from '../../ui/logger';
import { isStructuredOutput, printStructured, type OutputFormat } from '../../ui/output';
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
  type RuntimeContext,
} from '../context';

interface DirectPlanFlags {
  env?: string[];
  envFile?: string;
  envAtBuild?: boolean;
  parallelism?: string;
  scale?: string;
  maxDuration?: string;
  image?: string;
  name?: string;
  label?: string[];
  tag?: string[];
  dir?: string;
  skipBuild?: boolean;
}

interface RunCommandFlags extends DirectPlanFlags {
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

interface RenderCommandFlags extends DirectPlanFlags {
  envSecret?: boolean;
  cleanup?: string;
  keep?: boolean;
  redact?: boolean;
}

export function parseToleranceFlag(raw?: string): number | undefined {
  const num = parsePositiveNumber(raw, '--tolerance');
  if (num !== undefined && num < 1) {
    throw new ValidationError(`Invalid --tolerance value "${raw}": must be >= 1.`);
  }
  return num;
}

export function collectManifestList(planData: PlanRenderData): Array<Record<string, unknown>> {
  const manifests: Array<Record<string, unknown>> = [];
  if (planData.manifestResult.secretManifest) {
    manifests.push(planData.manifestResult.secretManifest as unknown as Record<string, unknown>);
  }
  manifests.push(planData.manifestResult.manifest as unknown as Record<string, unknown>);
  return manifests;
}

export function writeManifests(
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

export function handleRunResult(result: DeployRunResult, ctx: RuntimeContext): void {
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
}

export function registerRunCommands(program: Command, deps: ProgramDependencies = {}): void {
  // 1. k6ctl run [script]
  program
    .command('run [script]')
    .description('Deploy a k6 TestRun directly to Kubernetes (without auto-sizing)')
    .helpGroup('Execution:')
    .allowExcessArguments(true)
    .optionsGroup('Execution & Lifecycle Options:')
    .option('-w, --wait', 'Wait for TestRun completion and return k6/runner exit code')
    .option('-f, --follow', 'Follow runner logs in real time (implies --wait)')
    .option('--timeout <dur>', 'Override --wait timeout duration')
    .option('--cleanup <policy>', 'Cleanup policy after --wait (on-success|always|never)')
    .option('--keep', 'Shortcut for --cleanup never')
    .option('--stop-on-interrupt', 'Stop the TestRun in cluster on SIGINT (Ctrl+C) during --wait')
    .option('--dry-run', 'Render manifests without applying anything to the cluster')
    .option('--skip-hooks', 'Skip preRun and postRun hooks')
    .option('--skip-build', 'Skip script.buildCommand before script discovery/inspection')
    .optionsGroup('Environment & Script Options:')
    .option('-e, --env <KEY=VAL>', 'Environment variable for runners (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-secret', 'Inject literal env vars via an ephemeral Kubernetes Secret')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive (sanitized before upload)')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .optionsGroup('Overrides & Metadata Options:')
    .option('--parallelism <n>', 'Number of runner pods (positive integer >= 1)')
    .option('--scale <factor>', 'Multiply scenario rates/targets/VUs by a positive factor')
    .option('--max-duration <dur>', 'Cap total duration across script scenarios')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit TestRun name (DNS-1123, max 45 chars)')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag passed as --tag k=v (repeatable)', collectRepeatable, [])
    .addHelpText(
      'after',
      `\nExamples:\n` +
        `  $ k6ctl run checkout.js -P staging -w\n` +
        `  $ k6ctl run checkout.js --parallelism 4 -f\n` +
        `  $ k6ctl run checkout.js --dry-run -o yaml\n` +
        `  $ k6ctl run checkout.js -- --http-debug\n\n` +
        `Need automatic VU, pod, or resource sizing? See \`k6ctl auto --help\`.\n`,
    )
    .action(async (rawScript: string | undefined, opts: RunCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const { scriptArg, extraArgs } = extractPassthroughArgs(cmd, rawScript);
      const parallelism = parseParallelismFlag(opts.parallelism);

      const scale = parsePositiveNumber(opts.scale, '--scale');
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
        smart: false,
        scale,
        maxDuration: opts.maxDuration,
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

  // 2. k6ctl render [script]
  program
    .command('render [script]')
    .description('Render TestRun (and optional Secret) manifests without applying to the cluster')
    .helpGroup('Execution:')
    .allowExcessArguments(true)
    .optionsGroup('Output & Lifecycle Options:')
    .option('--redact', 'Redact sensitive env/Secret values in rendered manifests')
    .option('--cleanup <policy>', 'Cleanup policy annotation (on-success|always|never)')
    .option('--keep', 'Shortcut for --cleanup never')
    .option('--skip-build', 'Skip script.buildCommand before script discovery/inspection')
    .optionsGroup('Environment & Script Options:')
    .option('-e, --env <KEY=VAL>', 'Environment variable (repeatable)', collectRepeatable, [])
    .option('--env-file <path>', 'Path to .env file (default: .env if present)')
    .option('--env-secret', 'Inject literal env vars via an ephemeral Kubernetes Secret')
    .option('--env-at-build', 'Pass non-secret env vars to k6 inspect/archive')
    .option('--dir <path>', 'Directory to scan for interactive script selection')
    .optionsGroup('Overrides & Metadata Options:')
    .option('--parallelism <n>', 'Number of runner pods (positive integer >= 1)')
    .option('--scale <factor>', 'Multiply scenario rates/targets/VUs by a positive factor')
    .option('--max-duration <dur>', 'Cap total duration across script scenarios')
    .option('--image <img>', 'Override runner container image')
    .option('--name <name>', 'Explicit TestRun name (DNS-1123, max 45 chars)')
    .option('--label <k=v>', 'Additional Kubernetes label (repeatable)', collectRepeatable, [])
    .option('--tag <k=v>', 'Global k6 tag (repeatable)', collectRepeatable, [])
    .addHelpText(
      'after',
      `\nExamples:\n` +
        `  $ k6ctl render checkout.js --parallelism 2 --redact\n` +
        `  $ k6ctl render checkout.js -o json -- --http-debug\n\n` +
        `To render auto-sized manifests, use \`k6ctl auto run <script> --dry-run\`.\n`,
    )
    .action(async (rawScript: string | undefined, opts: RenderCommandFlags, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const { scriptArg, extraArgs } = extractPassthroughArgs(cmd, rawScript);
      const parallelism = parseParallelismFlag(opts.parallelism);

      const scale = parsePositiveNumber(opts.scale, '--scale');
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
        smart: false,
        scale,
        maxDuration: opts.maxDuration,
        image: opts.image,
        extraLabels,
        tags,
        extraArgs,
        cleanupPolicy,
        skipBuild: Boolean(opts.skipBuild),
        k6ctlVersion: ctx.version,
        evaluateCapacity: false,
        outputStream: ctx.stderr,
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
}
