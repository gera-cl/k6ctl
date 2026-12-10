import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { migrateV1Config } from '../../core/config/migrate';
import { ConfigError, UserAbortError } from '../../core/errors';
import { green, yellow } from '../../ui/colors';
import { logger } from '../../ui/logger';
import { isStructuredOutput, printStructured } from '../../ui/output';
import { confirmPrompt, isTTY } from '../../ui/prompts';
import {
  extractGlobalFlags,
  initRuntimeContext,
  type ProgramDependencies,
} from '../context';

export function registerMigrateCommand(program: Command, deps: ProgramDependencies = {}): void {
  program
    .command('migrate-config [path]')
    .description('Convert a v1 k6ctl.config.json file into a v2 k6ctl.yaml configuration')
    .helpGroup('Setup & Diagnostics:')
    .option('--out <file>', 'Destination YAML file path (default: k6ctl.yaml)')
    .option('--dry-run', 'Print migrated YAML to stdout without writing a file')
    .option('--force', 'Overwrite destination file if it already exists')
    .action(
      async (
        inputPathArg: string | undefined,
        opts: { out?: string; dryRun?: boolean; force?: boolean },
        cmd: Command,
      ) => {
        const globals = extractGlobalFlags(cmd);
        const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });

        const sourcePath = path.resolve(ctx.cwd, inputPathArg ?? 'k6ctl.config.json');
        if (!existsSync(sourcePath)) {
          throw new ConfigError(`v1 configuration file not found: "${inputPathArg ?? 'k6ctl.config.json'}".`, {
            hint: 'Pass the path explicitly: `k6ctl migrate-config path/to/k6ctl.config.json`.',
            details: { sourcePath },
          });
        }

        let parsedInput: unknown;
        try {
          const rawText = await fs.readFile(sourcePath, 'utf8');
          parsedInput = JSON.parse(rawText);
        } catch (err) {
          throw new ConfigError(
            `Failed to parse JSON in "${sourcePath}": ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }

        const migrated = migrateV1Config(parsedInput);
        const outPath = path.resolve(ctx.cwd, opts.out ?? 'k6ctl.yaml');

        if (opts.dryRun) {
          for (const warn of migrated.warnings) logger.warn(warn);
          for (const note of migrated.notes) logger.info(note);

          if (ctx.output === 'json') {
            printStructured(
              {
                sourcePath,
                outputPath: outPath,
                dryRun: true,
                config: migrated.config,
                yaml: migrated.yaml,
                notes: migrated.notes,
                warnings: migrated.warnings,
              },
              'json',
              ctx.stdout,
            );
          } else {
            ctx.stdout.write(migrated.yaml);
          }
          return;
        }

        if (existsSync(outPath) && !opts.force) {
          if (ctx.yes || !isTTY()) {
            throw new ConfigError(`Destination file already exists: "${outPath}".`, {
              hint: 'Pass --force to overwrite it, or --out <file> / --dry-run.',
              details: { outputPath: outPath },
            });
          }

          const confirmed = await confirmPrompt(
            `Destination "${path.relative(ctx.cwd, outPath) || outPath}" already exists. Overwrite?`,
            false,
            false,
          );
          if (!confirmed) {
            throw new UserAbortError('Migration cancelled by user.');
          }
        }

        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, migrated.yaml, 'utf8');

        if (ctx.output === 'json') {
          for (const warn of migrated.warnings) logger.warn(warn);
          printStructured(
            {
              sourcePath,
              outputPath: outPath,
              written: true,
              config: migrated.config,
              notes: migrated.notes,
              warnings: migrated.warnings,
            },
            'json',
            ctx.stdout,
          );
          return;
        }

        if (ctx.output === 'yaml') {
          for (const warn of migrated.warnings) logger.warn(warn);
          for (const note of migrated.notes) logger.info(note);
          ctx.stdout.write(migrated.yaml);
          return;
        }

        ctx.stdout.write(
          `${green('✔')} Migrated ${path.relative(ctx.cwd, sourcePath) || sourcePath} → ${path.relative(ctx.cwd, outPath) || outPath}\n`,
        );
        if (migrated.notes.length > 0) {
          ctx.stdout.write('\nNotes:\n');
          for (const note of migrated.notes) {
            ctx.stdout.write(`  • ${note}\n`);
          }
        }
        if (migrated.warnings.length > 0) {
          ctx.stdout.write('\nWarnings:\n');
          for (const warn of migrated.warnings) {
            ctx.stdout.write(`  ${yellow('⚠')} ${warn}\n`);
          }
        }
      },
    );
}
