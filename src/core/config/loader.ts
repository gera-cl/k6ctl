import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import yaml from 'js-yaml';
import { ConfigError } from '../errors';
import { sanitizeK8sLabel } from '../units';
import type { OutputFormat } from '../../ui/output';
import { deepMergeConfig, interpolateEnvVars, isPlainObject } from './merge';
import {
  K6ctlConfigSchema,
  type CleanupPolicy,
  type K6ctlConfig,
} from './schema';

const CONFIG_FILENAMES = ['k6ctl.yaml', 'k6ctl.yml', 'k6ctl.json'] as const;
const VALID_OUTPUT_FORMATS: readonly OutputFormat[] = ['table', 'json', 'yaml'];

export type ConfigSource = 'default' | 'config' | `profile:${string}` | 'env' | 'cli';

export interface LoadConfigOptions {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  profiles?: string | string[];
  namespace?: string;
  context?: string;
  image?: string;
  binary?: string;
  cleanupPolicy?: CleanupPolicy;
  envAsSecret?: boolean;
  parallelism?: number;
  output?: OutputFormat;
  noColor?: boolean;
  yes?: boolean;
}

export interface LoadedConfig {
  config: K6ctlConfig;
  configPath?: string;
  configDir: string;
  activeProfiles: string[];
  user: string;
  runtime: {
    output: OutputFormat;
    noColor: boolean;
    yes: boolean;
  };
  sources: Record<string, ConfigSource>;
}

/**
 * Walks upward from startDir looking for k6ctl.yaml, k6ctl.yml, or k6ctl.json.
 */
export function findConfigFile(startDir: string = process.cwd()): string | undefined {
  let currentDir = path.resolve(startDir);

  while (true) {
    for (const filename of CONFIG_FILENAMES) {
      const candidate = path.join(currentDir, filename);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // File does not exist or is inaccessible; continue searching
      }
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }
    currentDir = parentDir;
  }
}

function readGitConfig(key: string, cwd: string): string | undefined {
  try {
    const output = execFileSync('git', ['config', key], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const trimmed = output.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves user identity (§7.1):
 * K6CTL_USER > GITHUB_ACTOR > GITLAB_USER_LOGIN > git user.email > git user.name > USER > 'unknown'
 */
export function resolveUserIdentity(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const candidates: Array<string | undefined> = [
    env.K6CTL_USER?.trim(),
    env.GITHUB_ACTOR?.trim(),
    env.GITLAB_USER_LOGIN?.trim(),
  ];

  for (const candidate of candidates) {
    if (candidate) {
      return sanitizeK8sLabel(candidate);
    }
  }

  const gitIdentity = readGitConfig('user.email', cwd) ?? readGitConfig('user.name', cwd);
  if (gitIdentity) {
    return sanitizeK8sLabel(gitIdentity);
  }

  const osUser = env.USER?.trim() || env.USERNAME?.trim();
  if (osUser) {
    return sanitizeK8sLabel(osUser);
  }

  return 'unknown';
}

export function parseProfileList(input?: string | string[]): string[] {
  if (!input) return [];
  const items = Array.isArray(input) ? input : [input];
  const result: string[] = [];

  for (const item of items) {
    for (const part of item.split(',')) {
      const name = part.trim();
      if (name.length > 0) {
        result.push(name);
      }
    }
  }

  return result;
}

function parseTruthyEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '' || normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  return true;
}

function readConfigFile(filePath: string): Record<string, unknown> {
  let rawContent: string;
  try {
    rawContent = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Failed to read config file "${filePath}".`, { cause: err });
  }

  let parsed: unknown;
  const ext = path.extname(filePath).toLowerCase();
  try {
    if (ext === '.json') {
      parsed = JSON.parse(rawContent);
    } else {
      parsed = yaml.load(rawContent);
    }
  } catch (err) {
    throw new ConfigError(
      `Failed to parse config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  if (parsed === null || parsed === undefined) {
    return {};
  }

  if (!isPlainObject(parsed)) {
    throw new ConfigError(
      `Config file "${filePath}" must contain a YAML/JSON object at the root.`,
    );
  }

  return parsed;
}

function hasPath(obj: Record<string, unknown>, dotPath: string): 'set' | 'null' | 'absent' {
  const segments = dotPath.split('.');
  let current: unknown = obj;

  for (let i = 0; i < segments.length; i++) {
    if (!isPlainObject(current)) {
      return 'absent';
    }
    const key = segments[i];
    if (!Object.prototype.hasOwnProperty.call(current, key)) {
      return 'absent';
    }
    const next = current[key];
    if (next === null) {
      return 'null';
    }
    if (next === undefined) {
      return 'absent';
    }
    current = next;
  }

  return 'set';
}

const TRACKED_PATHS = [
  'namespace',
  'context',
  'parallelism',
  'cleanupPolicy',
  'envAsSecret',
  'runner.image',
  'k6.binary',
  'auto.tolerance',
] as const;

export function loadConfig(cliOptions: LoadConfigOptions = {}): LoadedConfig {
  const cwd = path.resolve(cliOptions.cwd ?? process.cwd());
  const env = cliOptions.env ?? process.env;

  // 1. Locate config file: CLI --config > K6CTL_CONFIG > upward search
  let configPath: string | undefined;
  let configSource: ConfigSource = 'default';

  const explicitConfigPath = cliOptions.configPath ?? env.K6CTL_CONFIG?.trim();
  if (explicitConfigPath) {
    const resolved = path.resolve(cwd, explicitConfigPath);
    if (!fs.existsSync(resolved)) {
      throw new ConfigError(`Config file not found: "${explicitConfigPath}".`, {
        details: { path: resolved },
      });
    }
    configPath = resolved;
    configSource = cliOptions.configPath ? 'cli' : 'env';
  } else {
    configPath = findConfigFile(cwd);
    if (configPath) {
      configSource = 'config';
    }
  }

  const configDir = configPath ? path.dirname(configPath) : cwd;
  const rawConfig = configPath ? readConfigFile(configPath) : {};

  // 2. Extract profiles map from raw config
  let rawProfiles: Record<string, Record<string, unknown>> = {};
  if (rawConfig.profiles !== undefined) {
    if (!isPlainObject(rawConfig.profiles)) {
      throw new ConfigError('Config field "profiles" must be an object mapping profile names to overrides.');
    }
    rawProfiles = rawConfig.profiles as Record<string, Record<string, unknown>>;
  }

  const baseWithoutProfiles: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawConfig)) {
    if (k !== 'profiles') {
      baseWithoutProfiles[k] = v;
    }
  }

  // 3. Determine active profiles: CLI -P > K6CTL_PROFILE
  const cliProfiles = parseProfileList(cliOptions.profiles);
  const envProfiles = parseProfileList(env.K6CTL_PROFILE);
  const activeProfiles = cliProfiles.length > 0 ? cliProfiles : envProfiles;

  // Track value sources across base config and profiles
  const sources: Record<string, ConfigSource> = {
    configFile: configSource,
    profiles: cliProfiles.length > 0 ? 'cli' : envProfiles.length > 0 ? 'env' : 'default',
    output: 'default',
    noColor: 'default',
    yes: 'default',
  };

  for (const dotPath of TRACKED_PATHS) {
    sources[dotPath] = hasPath(baseWithoutProfiles, dotPath) === 'set' ? 'config' : 'default';
  }

  // 4. Compose profiles left-to-right
  let merged = baseWithoutProfiles;
  for (const profileName of activeProfiles) {
    const profileDef = rawProfiles[profileName];
    if (profileDef === undefined) {
      const available = Object.keys(rawProfiles);
      throw new ConfigError(
        `Unknown profile "${profileName}".${available.length > 0 ? ` Available profiles: ${available.join(', ')}.` : ' No profiles defined in config.'}`,
        { details: { profile: profileName, available } },
      );
    }
    if (!isPlainObject(profileDef)) {
      throw new ConfigError(`Profile "${profileName}" must be an object.`);
    }

    const sanitizedProfile: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(profileDef)) {
      if (k !== 'profiles') {
        sanitizedProfile[k] = v;
      }
    }

    merged = deepMergeConfig(merged, sanitizedProfile);

    for (const dotPath of TRACKED_PATHS) {
      const status = hasPath(sanitizedProfile, dotPath);
      if (status === 'set') {
        sources[dotPath] = `profile:${profileName}`;
      } else if (status === 'null') {
        sources[dotPath] = 'default';
      }
    }
  }

  // 5. Interpolate environment variables on the active merged config
  const interpolated = interpolateEnvVars(merged, env);
  const withProfiles: Record<string, unknown> = {
    ...interpolated,
    profiles: rawProfiles,
  };

  // 6. Validate with Zod schema
  const parsed = K6ctlConfigSchema.safeParse(withProfiles);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => {
        const loc = issue.path.length > 0 ? issue.path.join('.') : '<root>';
        return `- ${loc}: ${issue.message}`;
      })
      .join('\n');

    const hasLegacySmart = 'smart' in rawConfig || 'smart' in interpolated;
    const looksLikeV1 =
      (configPath && path.basename(configPath) === 'k6ctl.config.json') ||
      'prometheus' in rawConfig ||
      'arguments' in rawConfig ||
      'cleanup' in rawConfig;

    const hint = hasLegacySmart
      ? 'The "smart" config section was renamed to "auto" (and "smart.enabled" was removed; use "k6ctl auto run" instead).'
      : looksLikeV1
        ? 'This looks like a v1 config file. Run "k6ctl migrate-config" to migrate to v2.'
        : undefined;

    throw new ConfigError(`Invalid k6ctl configuration:\n${issues}`, {
      hint,
      details: { configPath },
    });
  }

  const config: K6ctlConfig = parsed.data;

  // 7. Apply K6CTL_* environment overrides (§6.2)
  if (env.K6CTL_CONTEXT?.trim()) {
    config.context = env.K6CTL_CONTEXT.trim();
    sources['context'] = 'env';
  }
  if (env.K6CTL_NAMESPACE?.trim()) {
    config.namespace = env.K6CTL_NAMESPACE.trim();
    sources['namespace'] = 'env';
  }
  if (env.K6CTL_BINARY?.trim()) {
    config.k6.binary = env.K6CTL_BINARY.trim();
    sources['k6.binary'] = 'env';
  }

  let output: OutputFormat = 'table';
  if (env.K6CTL_OUTPUT?.trim()) {
    const rawOut = env.K6CTL_OUTPUT.trim().toLowerCase() as OutputFormat;
    if (!VALID_OUTPUT_FORMATS.includes(rawOut)) {
      throw new ConfigError(
        `Invalid K6CTL_OUTPUT value "${env.K6CTL_OUTPUT}". Expected one of: ${VALID_OUTPUT_FORMATS.join(', ')}.`,
      );
    }
    output = rawOut;
    sources['output'] = 'env';
  }

  let noColor = false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    noColor = true;
    sources['noColor'] = 'env';
  }
  const envNoColor = parseTruthyEnv(env.K6CTL_NO_COLOR);
  if (envNoColor !== undefined) {
    noColor = envNoColor;
    sources['noColor'] = 'env';
  }

  let yes = false;
  const envYes = parseTruthyEnv(env.K6CTL_YES);
  if (envYes !== undefined) {
    yes = envYes;
    sources['yes'] = 'env';
  }

  // 8. Apply CLI overrides (highest precedence)
  if (cliOptions.context !== undefined) {
    config.context = cliOptions.context;
    sources['context'] = 'cli';
  }
  if (cliOptions.namespace !== undefined) {
    config.namespace = cliOptions.namespace;
    sources['namespace'] = 'cli';
  }
  if (cliOptions.image !== undefined) {
    config.runner.image = cliOptions.image;
    sources['runner.image'] = 'cli';
  }
  if (cliOptions.binary !== undefined) {
    config.k6.binary = cliOptions.binary;
    sources['k6.binary'] = 'cli';
  }
  if (cliOptions.cleanupPolicy !== undefined) {
    config.cleanupPolicy = cliOptions.cleanupPolicy;
    sources['cleanupPolicy'] = 'cli';
  }
  if (cliOptions.envAsSecret !== undefined) {
    config.envAsSecret = cliOptions.envAsSecret;
    sources['envAsSecret'] = 'cli';
  }
  if (cliOptions.parallelism !== undefined) {
    config.parallelism = cliOptions.parallelism;
    sources['parallelism'] = 'cli';
  }
  if (cliOptions.output !== undefined) {
    if (!VALID_OUTPUT_FORMATS.includes(cliOptions.output)) {
      throw new ConfigError(
        `Invalid --output value "${cliOptions.output}". Expected one of: ${VALID_OUTPUT_FORMATS.join(', ')}.`,
      );
    }
    output = cliOptions.output;
    sources['output'] = 'cli';
  }
  if (cliOptions.noColor !== undefined) {
    noColor = cliOptions.noColor;
    sources['noColor'] = 'cli';
  }
  if (cliOptions.yes !== undefined) {
    yes = cliOptions.yes;
    sources['yes'] = 'cli';
  }

  // 9. Resolve hooks.*.workingDir relative to configDir (§6.1 & §12)
  for (const hook of [...config.hooks.preRun, ...config.hooks.postRun]) {
    if (hook.workingDir) {
      hook.workingDir = path.isAbsolute(hook.workingDir)
        ? hook.workingDir
        : path.resolve(configDir, hook.workingDir);
    } else {
      hook.workingDir = configDir;
    }
  }

  const user = resolveUserIdentity(env, cwd);

  return {
    config,
    configPath,
    configDir,
    activeProfiles,
    user,
    runtime: {
      output,
      noColor,
      yes,
    },
    sources,
  };
}
