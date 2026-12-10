import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { ConfigError, UserAbortError } from '../../core/errors';
import { green, yellow } from '../../ui/colors';
import { isStructuredOutput, printStructured } from '../../ui/output';
import { confirmPrompt, isTTY } from '../../ui/prompts';
import {
  extractGlobalFlags,
  initRuntimeContext,
  type ProgramDependencies,
} from '../context';

const DEFAULT_SCHEMA_URL =
  'https://raw.githubusercontent.com/gera-cl/k6ctl/main/schemas/k6ctl.schema.json';

const GITIGNORE_ENTRIES = ['.env', 'archive-*.tar', '.k6ctl-last-run.json'] as const;

export function buildInitConfigTemplate(namespace = 'default'): string {
  return `# yaml-language-server: $schema=${DEFAULT_SCHEMA_URL}
$schema: ${DEFAULT_SCHEMA_URL}

namespace: ${namespace}
cleanupPolicy: on-success # on-success | always | never
envAsSecret: false # true: mount literal env vars via an ephemeral Secret

runner:
  image: grafana/k6:latest
  imagePullPolicy: IfNotPresent
  resources:
    requests:
      cpu: 500m
      memory: 512Mi
    limits:
      cpu: 1
      memory: 1Gi

k6:
  binary: k6 # local k6 binary (or custom xk6 path)
  summaryMode: full # full | compact | disabled
  args: []
  quiet: true
  separate: false

script:
  storage: auto # auto | configmap | pvc | existing-pvc | local
  # Bundled / TypeScript project discovery & build (optional):
  # dir: ./dist
  # include:
  #   - "**/*.test.js"
  # exclude:
  #   - "**/helpers/**"
  # buildCommand: npm run build
  # buildWorkingDir: .
  # buildTimeout: 120s

# Auto-sizing settings used by \`k6ctl auto run|plan\`
auto:
  iterationDuration: 30s
  safetyFactor: 1.2
  tolerance: 3 # SUT degradation multiplier (>= 1)
  memoryPerVU: 5Mi
  podBaseMemory: 128Mi
  maxVUsPerPod: 500 # target VU cap per runner pod
  cpuTarget: 0.8
  sizeResources: false
  qos: burstable # burstable | guaranteed
  capacityCheck: auto # auto | strict | warn | off
  confirm: true # prompt before creating TestRun in auto mode

# Composable profiles: combine with -P staging,smoke
profiles:
  smoke:
    auto:
      tolerance: 2
    runner:
      resources:
        requests:
          cpu: 250m
          memory: 256Mi
  staging:
    env:
      BASE_URL: https://staging.example.com
  preprod:
    namespace: ${namespace === 'default' ? 'perf-preprod' : `${namespace}-preprod`}
    env:
      BASE_URL: https://preprod.example.com
`;
}

async function ensureGitignoreEntries(
  gitignorePath: string,
): Promise<{ updated: boolean; created: boolean; added: string[] }> {
  const existed = existsSync(gitignorePath);
  const existingContent = existed ? await fs.readFile(gitignorePath, 'utf8') : '';
  const existingLines = new Set(
    existingContent.split(/\r?\n/).map((line) => line.trim()),
  );

  const missing = GITIGNORE_ENTRIES.filter((entry) => !existingLines.has(entry));
  if (missing.length === 0) {
    return { updated: false, created: false, added: [] };
  }

  let nextContent = existingContent;
  if (nextContent.length > 0 && !nextContent.endsWith('\n')) {
    nextContent += '\n';
  }
  if (nextContent.length > 0) {
    nextContent += '\n';
  }
  nextContent += '# k6ctl\n';
  nextContent += `${missing.join('\n')}\n`;

  await fs.writeFile(gitignorePath, nextContent, 'utf8');
  return { updated: true, created: !existed, added: [...missing] };
}

export function registerInitCommand(program: Command, deps: ProgramDependencies = {}): void {
  program
    .command('init')
    .description('Create an initial k6ctl.yaml configuration and update .gitignore')
    .helpGroup('Setup & Diagnostics:')
    .option('--force', 'Overwrite existing k6ctl.yaml if present')
    .action(async (opts: { force?: boolean }, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });

      const configPath = path.join(ctx.cwd, 'k6ctl.yaml');
      const existed = existsSync(configPath);

      if (existed && !opts.force) {
        if (ctx.yes || !isTTY()) {
          throw new ConfigError(`Configuration file already exists: "${configPath}".`, {
            hint: 'Pass --force to overwrite the existing k6ctl.yaml.',
            details: { configPath },
          });
        }

        const confirmed = await confirmPrompt(
          'k6ctl.yaml already exists. Overwrite it?',
          false,
          false,
        );
        if (!confirmed) {
          throw new UserAbortError('Initialization cancelled by user.');
        }
      }

      const content = buildInitConfigTemplate(ctx.config.namespace || 'default');
      await fs.writeFile(configPath, content, 'utf8');

      const gitignorePath = path.join(ctx.cwd, '.gitignore');
      const gitignoreResult = await ensureGitignoreEntries(gitignorePath);

      const payload = {
        configPath,
        created: !existed,
        overwritten: existed,
        namespace: ctx.config.namespace || 'default',
        gitignorePath,
        gitignoreCreated: gitignoreResult.created,
        gitignoreUpdated: gitignoreResult.updated,
        gitignoreAdded: gitignoreResult.added,
      };

      if (isStructuredOutput(ctx.output)) {
        printStructured(payload, ctx.output, ctx.stdout);
        return;
      }

      const actionLabel = existed ? 'Overwrote' : 'Created';
      ctx.stdout.write(`${green('✔')} ${actionLabel} ${path.relative(ctx.cwd, configPath) || 'k6ctl.yaml'}\n`);
      if (gitignoreResult.updated) {
        ctx.stdout.write(
          `${green('✔')} ${gitignoreResult.created ? 'Created' : 'Updated'} .gitignore (added: ${gitignoreResult.added.join(', ')})\n`,
        );
      } else {
        ctx.stdout.write(`${yellow('ℹ')} .gitignore already contains k6ctl entries\n`);
      }
      ctx.stdout.write(
        '\nNext steps:\n  1. Review k6ctl.yaml and adjust namespace, runner.image, and profiles.\n  2. Run `k6ctl doctor` to verify local k6 and cluster capabilities.\n',
      );
    });
}
