import yaml from 'js-yaml';
import { ConfigError } from '../errors';
import { isPlainObject } from './merge';
import { K6ctlConfigSchema } from './schema';

export interface MigrateV1Result {
  config: Record<string, unknown>;
  yaml: string;
  warnings: string[];
  notes: string[];
}

const KNOWN_V1_KEYS = new Set([
  'namespace',
  'parallelism',
  'arguments',
  'cleanup',
  'quiet',
  'separate',
  'runner',
  'prometheus',
  'hooks',
]);

/**
 * Converts a v1 k6ctl.config.json object into a valid v2 k6ctl.yaml configuration.
 */
export function migrateV1Config(v1Input: unknown): MigrateV1Result {
  if (!isPlainObject(v1Input)) {
    throw new ConfigError('Invalid v1 configuration: expected a JSON object.');
  }

  const warnings: string[] = [];
  const notes: string[] = [];
  const v2: Record<string, unknown> = {};

  for (const key of Object.keys(v1Input)) {
    if (!KNOWN_V1_KEYS.has(key)) {
      warnings.push(`Unknown v1 field "${key}" was skipped during migration.`);
    }
  }

  if (typeof v1Input.namespace === 'string' && v1Input.namespace.trim().length > 0) {
    v2.namespace = v1Input.namespace;
  }

  if (typeof v1Input.parallelism === 'number') {
    if (!Number.isInteger(v1Input.parallelism) || v1Input.parallelism <= 0) {
      warnings.push(`Invalid v1 "parallelism" value (${v1Input.parallelism}); skipped.`);
    } else {
      v2.parallelism = v1Input.parallelism;
      notes.push(
        `Preserved parallelism: ${v1Input.parallelism}. In v2 you can also use "k6ctl auto run" (and configure the "auto:" section in k6ctl.yaml) for automatic pod calculation.`,
      );
    }
  }

  if (typeof v1Input.cleanup === 'boolean') {
    if (v1Input.cleanup) {
      v2.cleanupPolicy = 'always';
      notes.push(
        'Migrated cleanup: true → cleanupPolicy: always (v2 default is "on-success").',
      );
    } else {
      v2.cleanupPolicy = 'never';
      notes.push(
        'Migrated cleanup: false → cleanupPolicy: never (consider "on-success" to clean up passing runs automatically).',
      );
    }
  }

  // Migrate k6 options (arguments, quiet, separate)
  const k6Section: Record<string, unknown> = {};
  if (Array.isArray(v1Input.arguments)) {
    k6Section.args = v1Input.arguments.map((a) => String(a));
    notes.push('Moved root "arguments" to "k6.args".');
  }
  if (typeof v1Input.quiet === 'boolean') {
    k6Section.quiet = v1Input.quiet;
  }
  if (typeof v1Input.separate === 'boolean') {
    k6Section.separate = v1Input.separate;
  }
  if (Object.keys(k6Section).length > 0) {
    v2.k6 = k6Section;
  }

  // Migrate runner
  if (isPlainObject(v1Input.runner)) {
    const runnerSection: Record<string, unknown> = {};
    if (typeof v1Input.runner.image === 'string' && v1Input.runner.image.length > 0) {
      runnerSection.image = v1Input.runner.image;
    }
    if (isPlainObject(v1Input.runner.resources)) {
      const resources: Record<string, unknown> = {};
      if (isPlainObject(v1Input.runner.resources.requests)) {
        resources.requests = { ...v1Input.runner.resources.requests };
      }
      if (isPlainObject(v1Input.runner.resources.limits)) {
        resources.limits = { ...v1Input.runner.resources.limits };
      }
      if (Object.keys(resources).length > 0) {
        runnerSection.resources = resources;
      }
    }
    if (Object.keys(runnerSection).length > 0) {
      v2.runner = runnerSection;
    }
  }

  // Migrate prometheus → output.prometheus
  if (isPlainObject(v1Input.prometheus)) {
    if (typeof v1Input.prometheus.serverUrl === 'string' && v1Input.prometheus.serverUrl.length > 0) {
      const promSection: Record<string, unknown> = {
        serverUrl: v1Input.prometheus.serverUrl,
      };
      if (Array.isArray(v1Input.prometheus.trendStats)) {
        promSection.trendStats = v1Input.prometheus.trendStats.map((s) => String(s));
      }
      v2.output = { prometheus: promSection };
      notes.push('Moved "prometheus" to "output.prometheus".');
    } else {
      warnings.push('v1 "prometheus" block is missing a valid "serverUrl"; skipped.');
    }
  }

  // Migrate hooks (numeric timeout in seconds → duration string like "120s")
  if (isPlainObject(v1Input.hooks) && Array.isArray(v1Input.hooks.preRun)) {
    const migratedPreRun: Record<string, unknown>[] = [];
    for (const rawHook of v1Input.hooks.preRun) {
      if (!isPlainObject(rawHook)) {
        warnings.push('Skipped malformed entry in hooks.preRun.');
        continue;
      }
      if (typeof rawHook.name !== 'string' || typeof rawHook.command !== 'string') {
        warnings.push('Skipped hook in hooks.preRun missing "name" or "command".');
        continue;
      }
      const hook: Record<string, unknown> = {
        name: rawHook.name,
        command: rawHook.command,
      };
      if (typeof rawHook.workingDir === 'string' && rawHook.workingDir.length > 0) {
        hook.workingDir = rawHook.workingDir;
      }
      if (typeof rawHook.timeout === 'number' && Number.isFinite(rawHook.timeout) && rawHook.timeout > 0) {
        hook.timeout = `${rawHook.timeout}s`;
      } else if (typeof rawHook.timeout === 'string' && rawHook.timeout.trim().length > 0) {
        hook.timeout = rawHook.timeout.trim();
      }
      if (typeof rawHook.continueOnError === 'boolean') {
        hook.continueOnError = rawHook.continueOnError;
      }
      migratedPreRun.push(hook);
    }

    if (migratedPreRun.length > 0) {
      v2.hooks = { preRun: migratedPreRun };
      notes.push(
        'Converted hooks.preRun numeric timeouts to duration strings (e.g. "60s"). Note: in v2 workingDir resolves relative to k6ctl.yaml.',
      );
    }
  }

  // Validate migrated object against v2 schema
  const validation = K6ctlConfigSchema.safeParse(v2);
  if (!validation.success) {
    const details = validation.error.issues
      .map((i) => `- ${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('\n');
    throw new ConfigError(`Migrated configuration failed v2 validation:\n${details}`);
  }

  const yamlText =
    Object.keys(v2).length === 0
      ? '{}\n'
      : yaml.dump(v2, { noRefs: true, lineWidth: -1, sortKeys: false });

  return {
    config: v2,
    yaml: yamlText,
    warnings,
    notes,
  };
}
