#!/usr/bin/env node

import { CommanderError } from 'commander';
import { formatError, K6ctlError } from './core/errors';
import type { OutputFormat } from './ui/output';
import { createProgram } from './cli/program';

const VALID_OUTPUT_FORMATS: readonly OutputFormat[] = ['table', 'json', 'yaml'];

function resolveErrorOutputFormat(rawCliOutput: unknown): OutputFormat {
  const candidates = [
    typeof rawCliOutput === 'string' ? rawCliOutput : undefined,
    process.env.K6CTL_OUTPUT,
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const normalized = raw.trim().toLowerCase() as OutputFormat;
    if (VALID_OUTPUT_FORMATS.includes(normalized)) {
      return normalized;
    }
  }

  return 'table';
}

export async function main(argv: readonly string[] = process.argv): Promise<void> {
  const program = createProgram({ exitOverride: true });

  try {
    await program.parseAsync(argv as string[]);
  } catch (err) {
    if (err instanceof CommanderError) {
      process.exitCode = err.exitCode;
      return;
    }

    if (err instanceof K6ctlError && err.alreadyReported) {
      process.exitCode = err.exitCode;
      return;
    }

    const opts = program.opts<{ output?: string; verbose?: boolean }>();
    const output = resolveErrorOutputFormat(opts.output);
    const verbose = Boolean(opts.verbose);

    const formatted = formatError(err, { output, verbose });
    process.stderr.write(`${formatted.message}\n`);
    process.exitCode = formatted.exitCode;
  }
}

if (require.main === module) {
  void main();
}
