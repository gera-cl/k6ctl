import { Command } from 'commander';
import { registerCompletionCommand } from './commands/completion';
import { registerDoctorCommand } from './commands/doctor';
import { registerHistoryCommand } from './commands/history';
import { registerInitCommand } from './commands/init';
import { registerLifecycleCommands } from './commands/lifecycle';
import { registerMigrateCommand } from './commands/migrate';
import { registerRunCommands } from './commands/run';
import {
  collectRepeatable,
  getK6ctlVersion,
  type ProgramDependencies,
} from './context';

// Short flags permitted by §5.2 & §5.3 across the entire CLI
export const ALLOWED_SHORT_FLAGS = new Set([
  '-n',
  '-P',
  '-o',
  '-v',
  '-q',
  '-y',
  '-w',
  '-f',
  '-e',
]);

export interface ShortFlagUsage {
  commandPath: string;
  short: string;
  long?: string;
}

function applyRecursiveConfig(cmd: Command, deps: ProgramDependencies): void {
  if (deps.exitOverride) {
    cmd.exitOverride();
  }
  if (deps.stdout || deps.stderr) {
    cmd.configureOutput({
      ...(deps.stdout ? { writeOut: (str) => deps.stdout!.write(str) } : {}),
      ...(deps.stderr ? { writeErr: (str) => deps.stderr!.write(str) } : {}),
    });
  }
  for (const sub of cmd.commands) {
    applyRecursiveConfig(sub, deps);
  }
}

/**
 * Walks the entire Commander tree and returns every declared short flag.
 */
export function collectShortFlagUsages(program: Command): ShortFlagUsage[] {
  const usages: ShortFlagUsage[] = [];

  function walk(cmd: Command, prefix: string): void {
    const cmdPath = prefix ? `${prefix} ${cmd.name()}` : cmd.name();
    for (const opt of cmd.options) {
      if (opt.short) {
        usages.push({
          commandPath: cmdPath,
          short: opt.short,
          long: opt.long,
        });
      }
    }
    for (const sub of cmd.commands) {
      walk(sub, cmdPath);
    }
  }

  walk(program, '');
  return usages;
}

/**
 * Creates the full k6ctl v2 Commander program with all global flags and subcommands.
 */
export function createProgram(deps: ProgramDependencies = {}): Command {
  const program = new Command();

  program
    .name('k6ctl')
    .description('CLI tool to run and manage k6 tests on Kubernetes using k6-operator')
    .version(getK6ctlVersion(), '--version', 'Output the version number')
    .option('--context <ctx>', 'Kubernetes kubeconfig context')
    .option('-n, --namespace <ns>', 'Kubernetes namespace')
    .option('--config <path>', 'Path to k6ctl configuration file')
    .option(
      '-P, --profile <name>',
      'Configuration profile(s), repeatable or comma-separated (e.g. -P preprod,smoke)',
      collectRepeatable,
      [],
    )
    .option('-o, --output <fmt>', 'Output format: table (default), json, yaml')
    .option('-v, --verbose', 'Enable verbose debug logging')
    .option('-q, --quiet', 'Suppress informational output; show only errors and result')
    .option('--no-color', 'Disable colored output (also respects NO_COLOR and K6CTL_NO_COLOR)')
    .option('-y, --yes', 'Skip interactive confirmation prompts');

  registerInitCommand(program, deps);
  registerDoctorCommand(program, deps);
  registerMigrateCommand(program, deps);
  registerCompletionCommand(program, deps);
  registerRunCommands(program, deps);
  registerLifecycleCommands(program, deps);
  registerHistoryCommand(program, deps);

  applyRecursiveConfig(program, deps);

  return program;
}
