import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import {
  loadConfig,
  resolveUserIdentity,
  type LoadConfigOptions,
  type LoadedConfig,
} from '../core/config/loader';
import { K6ctlConfigSchema, type CleanupPolicy, type K6ctlConfig } from '../core/config/schema';
import { ConfigError, ValidationError } from '../core/errors';
import { K8sClient } from '../core/k8s/client';
import { HistoryStore } from '../core/smart/history';
import { resetColorEnabled, setColorEnabled } from '../ui/colors';
import { configureLogger } from '../ui/logger';
import type { OutputFormat } from '../ui/output';

const VALID_OUTPUT_FORMATS: readonly OutputFormat[] = ['table', 'json', 'yaml'];
const VALID_CLEANUP_POLICIES: readonly CleanupPolicy[] = ['on-success', 'always', 'never'];

let cachedVersion: string | undefined;

/**
 * Reads package version without violating tsconfig `rootDir: "./src"`.
 */
export function getK6ctlVersion(): string {
  if (cachedVersion) {
    return cachedVersion;
  }

  const candidates = [
    path.resolve(__dirname, '../../package.json'),
    path.resolve(__dirname, '../package.json'),
  ];

  for (const pkgPath of candidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
          cachedVersion = parsed.version.trim();
          return cachedVersion;
        }
      }
    } catch {
      // try next candidate
    }
  }

  cachedVersion = '2.0.0';
  return cachedVersion;
}

export interface GlobalFlags {
  context?: string;
  namespace?: string;
  config?: string;
  profile?: string[];
  output?: OutputFormat;
  verbose?: boolean;
  quiet?: boolean;
  color?: boolean;
  yes?: boolean;
}

export interface ProgramDependencies {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  k8sClientFactory?: (context?: string) => K8sClient;
  historyStore?: HistoryStore;
  exitOverride?: boolean;
}

export interface InitRuntimeContextOptions extends ProgramDependencies {
  configOverrides?: Partial<LoadConfigOptions>;
  /** Skip reading k6ctl.yaml (used by init, migrate-config, completion). */
  skipConfigLoad?: boolean;
}

export interface RuntimeContext {
  loadedConfig: LoadedConfig;
  config: K6ctlConfig;
  output: OutputFormat;
  noColor: boolean;
  yes: boolean;
  verbose: boolean;
  quiet: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  version: string;
  createK8sClient: () => K8sClient;
  createHistoryStore: () => HistoryStore;
}

/**
 * Repeatable option collector for Commander flags (`-P`, `-e`, `--label`, `--tag`).
 */
export function collectRepeatable(val: string, prev: string[] = []): string[] {
  return [...prev, val];
}

/**
 * Extracts global flags from a Commander command while distinguishing explicit CLI flags
 * from Commander defaults (e.g. `--no-color`).
 */
export function extractGlobalFlags(cmd: Command): GlobalFlags {
  const all = cmd.optsWithGlobals() as GlobalFlags;

  // Walk to root program to check whether `--no-color` was explicitly provided on CLI
  let root: Command = cmd;
  while (root.parent) {
    root = root.parent;
  }
  const colorSource = root.getOptionValueSource('color');
  const explicitColor = colorSource === 'cli' ? all.color : undefined;

  return {
    context: all.context,
    namespace: all.namespace,
    config: all.config,
    profile: Array.isArray(all.profile) ? all.profile : undefined,
    output: all.output,
    verbose: all.verbose,
    quiet: all.quiet,
    color: explicitColor,
    yes: all.yes,
  };
}

function parseTruthyEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '' || normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  return true;
}

function buildFallbackLoadedConfig(
  globalFlags: GlobalFlags,
  cwd: string,
  env: NodeJS.ProcessEnv,
): LoadedConfig {
  const config = K6ctlConfigSchema.parse({});
  if (env.K6CTL_CONTEXT?.trim()) config.context = env.K6CTL_CONTEXT.trim();
  if (env.K6CTL_NAMESPACE?.trim()) config.namespace = env.K6CTL_NAMESPACE.trim();
  if (env.K6CTL_BINARY?.trim()) config.k6.binary = env.K6CTL_BINARY.trim();
  if (globalFlags.context !== undefined) config.context = globalFlags.context;
  if (globalFlags.namespace !== undefined) config.namespace = globalFlags.namespace;

  let output: OutputFormat = 'table';
  if (env.K6CTL_OUTPUT?.trim()) {
    const raw = env.K6CTL_OUTPUT.trim().toLowerCase() as OutputFormat;
    if (!VALID_OUTPUT_FORMATS.includes(raw)) {
      throw new ConfigError(
        `Invalid K6CTL_OUTPUT value "${env.K6CTL_OUTPUT}". Expected one of: ${VALID_OUTPUT_FORMATS.join(', ')}.`,
      );
    }
    output = raw;
  }
  if (globalFlags.output !== undefined) {
    if (!VALID_OUTPUT_FORMATS.includes(globalFlags.output)) {
      throw new ConfigError(
        `Invalid --output value "${globalFlags.output}". Expected one of: ${VALID_OUTPUT_FORMATS.join(', ')}.`,
      );
    }
    output = globalFlags.output;
  }

  let noColor = false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') noColor = true;
  const envNoColor = parseTruthyEnv(env.K6CTL_NO_COLOR);
  if (envNoColor !== undefined) noColor = envNoColor;
  if (globalFlags.color === false) noColor = true;

  let yes = false;
  const envYes = parseTruthyEnv(env.K6CTL_YES);
  if (envYes !== undefined) yes = envYes;
  if (globalFlags.yes !== undefined) yes = globalFlags.yes;

  return {
    config,
    configDir: cwd,
    activeProfiles: [],
    user: resolveUserIdentity(env, cwd),
    runtime: { output, noColor, yes },
    sources: {},
  };
}

/**
 * Initializes the runtime context for any CLI command:
 * - Applies full configuration precedence (`CLI > K6CTL_* > profiles > base > defaults`).
 * - Configures colors and logger, strictly routing all logs/spinners to `stderr` so `stdout`
 *   remains 100% clean for `-o json|yaml` (§5.2).
 * - Creates a lazy `K8sClient` factory so offline commands need no kubeconfig.
 */
export function initRuntimeContext(
  globalFlags: GlobalFlags,
  opts: InitRuntimeContextOptions = {},
): RuntimeContext {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const env = opts.env ?? process.env;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;

  const explicitNoColor = globalFlags.color === false ? true : undefined;
  const profiles =
    globalFlags.profile && globalFlags.profile.length > 0 ? globalFlags.profile : undefined;

  const loadedConfig = opts.skipConfigLoad
    ? buildFallbackLoadedConfig(globalFlags, cwd, env)
    : loadConfig({
        cwd,
        env,
        configPath: globalFlags.config,
        context: globalFlags.context,
        namespace: globalFlags.namespace,
        profiles,
        output: globalFlags.output,
        noColor: explicitNoColor,
        yes: globalFlags.yes,
        ...opts.configOverrides,
      });

  const output = loadedConfig.runtime.output;
  const noColor = loadedConfig.runtime.noColor;
  const yes = loadedConfig.runtime.yes;
  const verbose = Boolean(globalFlags.verbose);
  const quiet = Boolean(globalFlags.quiet);

  // Configure colors without forcing ANSI onto non-TTY streams
  if (noColor) {
    setColorEnabled(false);
  } else {
    resetColorEnabled();
  }

  // Always direct logs to stderr to uphold the §5.2 `-o json|yaml` stdout contract
  const level = verbose ? 'debug' : quiet ? 'error' : 'info';
  configureLogger({
    level,
    outputFormat: output,
    ...(noColor ? { noColor: true } : {}),
    stream: stderr,
  });

  let cachedClient: K8sClient | undefined;
  const createK8sClient = (): K8sClient => {
    if (!cachedClient) {
      cachedClient = opts.k8sClientFactory
        ? opts.k8sClientFactory(loadedConfig.config.context)
        : new K8sClient({ context: loadedConfig.config.context });
    }
    return cachedClient;
  };

  let cachedHistoryStore: HistoryStore | undefined = opts.historyStore;
  const createHistoryStore = (): HistoryStore => {
    if (!cachedHistoryStore) {
      cachedHistoryStore = new HistoryStore();
    }
    return cachedHistoryStore;
  };

  return {
    loadedConfig,
    config: loadedConfig.config,
    output,
    noColor,
    yes,
    verbose,
    quiet,
    cwd,
    env,
    stdout,
    stderr,
    version: getK6ctlVersion(),
    createK8sClient,
    createHistoryStore,
  };
}

export function parseKeyValueFlags(
  items: readonly string[] | undefined,
  flagName: string,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!items || items.length === 0) {
    return result;
  }

  for (const raw of items) {
    const eqIdx = raw.indexOf('=');
    if (eqIdx <= 0) {
      throw new ValidationError(`Invalid ${flagName} value "${raw}": expected key=value format.`, {
        hint: `Example: ${flagName} env=staging`,
      });
    }
    const key = raw.slice(0, eqIdx).trim();
    const val = raw.slice(eqIdx + 1);
    if (!key) {
      throw new ValidationError(`Invalid ${flagName} value "${raw}": key cannot be empty.`);
    }
    result[key] = val;
  }

  return result;
}

export function parseParallelismFlag(val?: string): number | 'auto' | undefined {
  if (val === undefined) {
    return undefined;
  }
  const trimmed = val.trim().toLowerCase();
  if (trimmed === 'auto') {
    return 'auto';
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new ValidationError(
      `Invalid --parallelism value "${val}": expected a positive integer or "auto".`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new ValidationError(
      `Invalid --parallelism value "${val}": must be a positive integer >= 1 or "auto".`,
    );
  }
  return num;
}

export function parsePositiveNumber(val: string | undefined, flagName: string): number | undefined {
  if (val === undefined) return undefined;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    throw new ValidationError(`Invalid ${flagName} value "${val}": expected a positive number.`);
  }
  return num;
}

export function parsePositiveInt(val: string | undefined, flagName: string): number | undefined {
  if (val === undefined) return undefined;
  if (!/^\d+$/.test(val.trim())) {
    throw new ValidationError(`Invalid ${flagName} value "${val}": expected a positive integer.`);
  }
  const num = Number(val.trim());
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new ValidationError(`Invalid ${flagName} value "${val}": expected a positive integer.`);
  }
  return num;
}

export function parseNonNegativeInt(val: string | undefined, flagName: string): number | undefined {
  if (val === undefined) return undefined;
  if (!/^\d+$/.test(val.trim())) {
    throw new ValidationError(
      `Invalid ${flagName} value "${val}": expected a non-negative integer.`,
    );
  }
  const num = Number(val.trim());
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new ValidationError(
      `Invalid ${flagName} value "${val}": expected a non-negative integer.`,
    );
  }
  return num;
}

export function parseCleanupPolicyFlag(val: string | undefined): CleanupPolicy | undefined {
  if (val === undefined) return undefined;
  const normalized = val.trim().toLowerCase() as CleanupPolicy;
  if (!VALID_CLEANUP_POLICIES.includes(normalized)) {
    throw new ValidationError(
      `Invalid --cleanup value "${val}". Expected one of: ${VALID_CLEANUP_POLICIES.join(', ')}.`,
    );
  }
  return normalized;
}

/**
 * Extracts optional `[script]` and literal passthrough args after `--` for `run` and `render`.
 */
export function extractPassthroughArgs(
  cmd: Command,
  rawScript?: string,
): { scriptArg?: string; extraArgs: string[] } {
  let root: Command = cmd;
  while (root.parent) {
    root = root.parent;
  }
  const rawArgs = (root as Command & { rawArgs?: string[] }).rawArgs ?? [];
  const sepIdx = rawArgs.indexOf('--');

  if (sepIdx === -1) {
    if (cmd.args.length > 1) {
      throw new ValidationError(
        `Unexpected extra positional arguments: ${cmd.args.slice(1).join(' ')}`,
        {
          hint: 'Pass literal k6 arguments after "--", e.g.: k6ctl run script.js -- --http-debug',
        },
      );
    }
    return { scriptArg: rawScript, extraArgs: [] };
  }

  const extraArgs = rawArgs.slice(sepIdx + 1);
  // If every positional arg came from after `--`, no script arg was supplied before `--`
  const preSepCount = cmd.args.length - extraArgs.length;
  if (preSepCount > 1) {
    throw new ValidationError(
      `Unexpected extra positional arguments before "--": ${cmd.args.slice(1, preSepCount).join(' ')}`,
    );
  }

  return {
    scriptArg: preSepCount === 1 ? rawScript : undefined,
    extraArgs,
  };
}
