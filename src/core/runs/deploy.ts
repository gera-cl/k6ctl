import crypto from 'node:crypto';
import { existsSync, promises as fs, statSync } from 'node:fs';
import path from 'node:path';
import type * as k8s from '@kubernetes/client-node';
import {
  CapacityError,
  ClusterError,
  ExitCode,
  ScriptError,
  UserAbortError,
  ValidationError,
} from '../errors';
import { loadEnvFile, parseEnvFlags, resolveEnvVars } from '../config/env';
import type { K6ctlConfig } from '../config/schema';
import { executeHooks } from '../hooks/runner';
import { detectClusterCapabilities } from '../k8s/capabilities';
import type { K8sClient } from '../k8s/client';
import {
  buildTestRunManifest,
  resolveStorageStrategy,
  type ConfiguredStorageStrategy,
} from '../k8s/manifestBuilder';
import type { ClusterCapabilities, OwnerReferenceInput, TestRunResource } from '../k8s/types';
import { buildScriptArchive } from '../script/archive';
import { inspectScript } from '../script/exec';
import { matchesAnyGlob } from '../script/glob';
import { detectScriptSourceSignals } from '../script/hash';
import type { K6InspectResult, K6ScenarioConfig, ScriptSourceSignals } from '../script/types';
import {
  evaluateClusterCapacity,
  fetchClusterCapacitySnapshot,
  type CapacityAlternative,
  type CapacityEvaluationResult,
  type CapacitySnapshot,
} from '../smart/capacity';
import { HistoryStore } from '../smart/history';
import { calculateSmartPlan } from '../smart/model';
import {
  applyMaxDurationToScenarios,
  applyScaleToScenarios,
  buildCalibrationScenarios,
  normalizeScenarios,
  parseIterationDurationFlag,
} from '../smart/scenarios';
import type {
  HistoryPodMetrics,
  HistoryScenarioStats,
  PodMetricSample as SmartPodMetricSample,
} from '../smart/types';
import {
  formatDuration,
  parseDurationToSeconds,
  sanitizeRunName,
  validateRunName,
} from '../units';
import { getLoggerConfig, logger, registerSecrets } from '../../ui/logger';
import { isStructuredOutput } from '../../ui/output';
import { createSpinner } from '../../ui/spinner';
import { PhaseTimer } from '../../ui/timing';
import {
  confirmPrompt,
  isTTY,
  searchSelectPrompt,
  selectPrompt,
  type PromptChoice,
} from '../../ui/prompts';
import { formatCapacityFailure, formatPlanTable } from './planFormatter';
import type {
  CalibrateOptions,
  CalibrateResult,
  DeployOptions,
  DeployRunResult,
  PlanRenderData,
} from './types';
import { waitForRun } from './wait';

export interface DeployDependencies {
  inspectScript?: typeof inspectScript;
  detectScriptSourceSignals?: typeof detectScriptSourceSignals;
  buildScriptArchive?: typeof buildScriptArchive;
  evaluateClusterCapacity?: typeof evaluateClusterCapacity;
  detectClusterCapabilities?: typeof detectClusterCapabilities;
  executeHooks?: typeof executeHooks;
  waitForRun?: typeof waitForRun;
  isTTY?: typeof isTTY;
  confirmPrompt?: typeof confirmPrompt;
  selectPrompt?: typeof selectPrompt;
  searchSelectPrompt?: typeof searchSelectPrompt;
}

const SCRIPT_EXTENSIONS = new Set(['.js', '.ts', '.mjs', '.cjs']);
const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const EXPLICIT_DIR_IGNORED_SCAN_DIRS = new Set(['node_modules', '.git']);
const DEFAULT_SCAN_MAX_DEPTH = 5;
const MIN_RECOMMENDED_CALIBRATION_DURATION_SEC = 45;
const MIN_CALIBRATION_SAMPLES = 30;
const DEFAULT_CALIBRATION_DURATION_SEC = 60;
const DEFAULT_CALIBRATION_FRACTION = 0.05;

function cloneConfigWithOverrides(
  base: K6ctlConfig,
  opts: {
    image?: string;
    cleanupPolicy?: K6ctlConfig['cleanupPolicy'];
    envSecret?: boolean;
    tolerance?: number;
    parallelism?: number;
    maxVUsPerPod?: number;
  },
): K6ctlConfig {
  return {
    ...base,
    ...(opts.cleanupPolicy !== undefined ? { cleanupPolicy: opts.cleanupPolicy } : {}),
    ...(opts.envSecret !== undefined ? { envAsSecret: opts.envSecret } : {}),
    ...(opts.parallelism !== undefined ? { parallelism: opts.parallelism } : {}),
    runner: {
      ...base.runner,
      ...(opts.image !== undefined ? { image: opts.image } : {}),
    },
    auto: {
      ...base.auto,
      ...(opts.tolerance !== undefined ? { tolerance: opts.tolerance } : {}),
      ...(opts.maxVUsPerPod !== undefined ? { maxVUsPerPod: opts.maxVUsPerPod } : {}),
    },
  };
}

async function scanScriptsInDir(
  dirPath: string,
  opts: {
    maxDepth?: number;
    ignoredDirs?: ReadonlySet<string>;
    include?: readonly string[];
    exclude?: readonly string[];
  } = {},
): Promise<string[]> {
  const maxDepth = opts.maxDepth ?? DEFAULT_SCAN_MAX_DEPTH;
  const ignoredDirs = opts.ignoredDirs ?? IGNORED_SCAN_DIRS;
  const include = opts.include ?? [];
  const exclude = opts.exclude ?? [];
  const results: string[] = [];

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) {
          await walk(fullPath, depth + 1);
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SCRIPT_EXTENSIONS.has(ext)) {
          continue;
        }
        const relPath = path.relative(dirPath, fullPath).replace(/\\/g, '/');
        if (include.length > 0 && !matchesAnyGlob(relPath, include)) {
          continue;
        }
        if (exclude.length > 0 && matchesAnyGlob(relPath, exclude)) {
          continue;
        }
        results.push(fullPath);
      }
    }
  }

  await walk(dirPath, 0);
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

async function runScriptBuildCommand(
  opts: {
    scriptConfig: K6ctlConfig['script'];
    namespace: string;
    profileKey: string;
    configDir: string;
    skipBuild?: boolean;
    isLocalOrExistingStorage: boolean;
    timer: PhaseTimer;
  },
  deps: Pick<DeployDependencies, 'executeHooks'> = {},
): Promise<void> {
  if (opts.skipBuild || opts.isLocalOrExistingStorage || !opts.scriptConfig.buildCommand) {
    return;
  }

  const runHooksFn = deps.executeHooks ?? executeHooks;
  const buildCommand = opts.scriptConfig.buildCommand;

  await opts.timer.measure('script.build', () =>
    runHooksFn(
      [
        {
          name: 'script-build',
          command: buildCommand,
          workingDir: opts.scriptConfig.buildWorkingDir,
          timeout: opts.scriptConfig.buildTimeout,
          continueOnError: false,
        },
      ],
      {
        namespace: opts.namespace,
        profile: opts.profileKey,
        phase: 'build',
      },
      {
        defaultWorkingDir: opts.configDir,
      },
    ),
  );
}

/**
 * Resolves the target script path, offering interactive fuzzy selection when TTY is attached
 * and failing fast without TTY (fix B10).
 */
export async function resolveScriptPath(
  opts: {
    scriptArg?: string;
    dir?: string;
    cwd?: string;
    configScriptDir?: string;
    configDir?: string;
    include?: readonly string[];
    exclude?: readonly string[];
    storageStrategy?: ConfiguredStorageStrategy;
  },
  deps: Pick<DeployDependencies, 'isTTY' | 'searchSelectPrompt'> = {},
): Promise<string> {
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const isRemoteStorage =
    opts.storageStrategy === 'local' || opts.storageStrategy === 'existing-pvc';

  if (opts.scriptArg && opts.scriptArg.trim().length > 0) {
    const trimmed = opts.scriptArg.trim();
    if (isRemoteStorage) {
      return trimmed;
    }
    const resolved = path.resolve(cwd, trimmed);
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      throw new ValidationError(`Script file not found: "${trimmed}".`, {
        hint: 'Verify the path relative to your current working directory.',
        details: { scriptArg: trimmed, resolved },
      });
    }
    return resolved;
  }

  if (isRemoteStorage) {
    throw new ValidationError(
      `A script path argument is required when script.storage is "${opts.storageStrategy}".`,
    );
  }

  const checkTTY = deps.isTTY ?? isTTY;
  if (!checkTTY()) {
    throw new ValidationError(
      'No script argument provided and interactive selection is unavailable without a TTY.',
      {
        hint: 'Pass the script path explicitly: `k6ctl run <script.js>`',
      },
    );
  }

  // Scan root priority: CLI --dir > config script.dir > cwd
  let scanRoot: string;
  let scanRootLabel: string;
  let hasExplicitDir = false;

  if (opts.dir && opts.dir.trim().length > 0) {
    scanRoot = path.resolve(cwd, opts.dir);
    scanRootLabel = opts.dir;
    hasExplicitDir = true;
  } else if (opts.configScriptDir && opts.configScriptDir.trim().length > 0) {
    const baseDir = opts.configDir ? path.resolve(opts.configDir) : cwd;
    scanRoot = path.resolve(baseDir, opts.configScriptDir);
    scanRootLabel = opts.configScriptDir;
    hasExplicitDir = true;
  } else {
    scanRoot = cwd;
    scanRootLabel = cwd;
  }

  if (!existsSync(scanRoot) || !statSync(scanRoot).isDirectory()) {
    throw new ValidationError(`Script directory not found: "${scanRootLabel}".`, {
      hint: opts.dir
        ? 'Verify the --dir path.'
        : opts.configScriptDir
          ? 'Verify "script.dir" in k6ctl.yaml or ensure script.buildCommand creates it.'
          : undefined,
    });
  }

  const include = opts.include ?? [];
  const exclude = opts.exclude ?? [];
  const files = await scanScriptsInDir(scanRoot, {
    ignoredDirs: hasExplicitDir ? EXPLICIT_DIR_IGNORED_SCAN_DIRS : IGNORED_SCAN_DIRS,
    include,
    exclude,
  });

  if (files.length === 0) {
    const activeFilters: string[] = [];
    if (include.length > 0) {
      activeFilters.push(`include=[${include.join(', ')}]`);
    }
    if (exclude.length > 0) {
      activeFilters.push(`exclude=[${exclude.join(', ')}]`);
    }
    const filterMsg =
      activeFilters.length > 0 ? ` matching filters (${activeFilters.join('; ')})` : '';
    throw new ValidationError(
      `No k6 scripts (.js/.ts/.mjs/.cjs) found in "${scanRoot}"${filterMsg}.`,
      {
        hint:
          activeFilters.length > 0
            ? 'Adjust script.include/script.exclude in k6ctl.yaml, pass a script path directly, or specify --dir <path>.'
            : 'Pass a script path directly, configure script.dir in k6ctl.yaml, or specify a different directory with --dir <path>.',
      },
    );
  }

  const choices: PromptChoice<string>[] = files.map((absPath) => ({
    name: path.relative(cwd, absPath) || path.basename(absPath),
    value: absPath,
  }));

  const searchFn = deps.searchSelectPrompt ?? searchSelectPrompt;
  return await searchFn('Select a k6 script to run:', choices, {
    hint: 'Pass the script path explicitly as an argument.',
  });
}

function buildBuildTimeEnv(
  resolvedEnv: ReturnType<typeof resolveEnvVars>,
  envAtBuild: boolean,
  warnings: string[],
): Record<string, string> | undefined {
  if (!envAtBuild) {
    return undefined;
  }

  const nonSecretLiterals: Record<string, string> = {};
  const skippedSecrets: string[] = [];

  for (const entry of Object.values(resolvedEnv.entries)) {
    if (entry.kind === 'secretRef') {
      skippedSecrets.push(entry.key);
      continue;
    }
    if (entry.kind === 'literal' && entry.value !== undefined) {
      if (entry.sensitive) {
        skippedSecrets.push(entry.key);
        continue;
      }
      nonSecretLiterals[entry.key] = entry.value;
    }
  }

  warnings.push(
    '--env-at-build is enabled: non-secret variables will be passed to k6 inspect/archive and sanitized from metadata.json before upload.',
  );
  if (skippedSecrets.length > 0) {
    warnings.push(
      `Skipped sensitive/secretRef variable(s) during --env-at-build: ${skippedSecrets.join(', ')}.`,
    );
  }

  return Object.keys(nonSecretLiterals).length > 0 ? nonSecretLiterals : undefined;
}

function resolveEnvForDeploy(
  config: K6ctlConfig,
  opts: { cwd: string; envFile?: string; envFlags?: string[]; envAtBuild?: boolean },
  warnings: string[],
): {
  resolvedEnv: ReturnType<typeof resolveEnvVars>;
  envAtBuildMap?: Record<string, string>;
} {
  const envFileLoaded = opts.envFile
    ? loadEnvFile(path.resolve(opts.cwd, opts.envFile), { required: true })
    : loadEnvFile(path.join(opts.cwd, '.env'), { required: false });

  const cliEnvMap = parseEnvFlags(opts.envFlags ?? []);
  const resolvedEnv = resolveEnvVars(config.env, envFileLoaded, cliEnvMap);

  warnings.push(...resolvedEnv.warnings);

  // Register sensitive literal values for automatic log redaction (§10)
  const sensitiveValues = Object.values(resolvedEnv.entries)
    .filter((e) => e.sensitive && e.kind === 'literal' && e.value)
    .map((e) => e.value!);
  if (sensitiveValues.length > 0) {
    registerSecrets(sensitiveValues);
  }

  const envAtBuildMap = buildBuildTimeEnv(resolvedEnv, Boolean(opts.envAtBuild), warnings);
  return { resolvedEnv, envAtBuildMap };
}

function createScenariosMetadataModifier(
  scenarios: Record<string, K6ScenarioConfig>,
): (metadata: Record<string, unknown>) => void {
  return (metadata: Record<string, unknown>) => {
    const existingOptions =
      metadata.options && typeof metadata.options === 'object' && !Array.isArray(metadata.options)
        ? (metadata.options as Record<string, unknown>)
        : {};
    const nextOptions: Record<string, unknown> = { ...existingOptions };
    delete nextOptions.vus;
    delete nextOptions.duration;
    delete nextOptions.stages;
    delete nextOptions.iterations;
    nextOptions.scenarios = scenarios;
    metadata.options = nextOptions;
  };
}

function deriveRunName(scriptPath: string, explicitName?: string): string {
  if (explicitName !== undefined && explicitName.trim().length > 0) {
    const trimmed = explicitName.trim();
    const validation = validateRunName(trimmed);
    if (!validation.valid) {
      throw new ValidationError(validation.reason ?? `Invalid run name "${trimmed}".`, {
        hint: 'Use lowercase DNS-1123 characters (a-z, 0-9, "-") with maximum length 45 characters.',
      });
    }
    return trimmed;
  }
  return sanitizeRunName(path.basename(scriptPath));
}

function buildSmartPlanSummaryAnnotation(
  plan: PlanRenderData['plan'],
): Record<string, unknown> {
  return {
    smartEnabled: plan.smartEnabled,
    source: plan.source,
    parallelism: plan.parallelism,
    peakConcurrentMaxVUs: plan.peakConcurrentMaxVUs,
    peakConcurrentPreAllocatedVUs: plan.peakConcurrentPreAllocatedVUs,
    tolerance: plan.tolerance,
    qos: plan.qos,
  };
}

function extractArchiveSizeAndHashesFallback(scriptPath: string, inspect: K6InspectResult): {
  codeHash: string;
  optionsHash: string;
  archiveSize: number;
} {
  const codeHash = crypto.createHash('sha256').update(scriptPath).digest('hex').slice(0, 12);
  const optionsHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(inspect))
    .digest('hex')
    .slice(0, 12);
  return { codeHash, optionsHash, archiveSize: 0 };
}

/**
 * Shared planning step for `plan`, `render`, and `run`:
 * resolves script, loads env (fatal on invalid `.env`), inspects script, queries HistoryStore,
 * calculates Smart v2 plan, evaluates cluster capacity (if client available), and renders TestRun manifest.
 */
export async function prepareRunPlan(
  opts: DeployOptions,
  deps: DeployDependencies = {},
): Promise<PlanRenderData> {
  const timer = opts.timer ?? new PhaseTimer();

  try {
    const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
    const warnings: string[] = [];

    const effectiveConfig = cloneConfigWithOverrides(opts.loadedConfig.config, {
      image: opts.image,
      cleanupPolicy: opts.cleanupPolicy,
      envSecret: opts.envSecret,
      tolerance: opts.tolerance,
      parallelism: opts.parallelism,
    });

    const namespace = effectiveConfig.namespace;
    let resolvedClientContext: string | undefined;
    if (!effectiveConfig.context && opts.client) {
      try {
        resolvedClientContext = opts.client.getCurrentContext();
      } catch (err) {
        if (!opts.degradeOfflineOnClusterError) {
          throw err;
        }
      }
    }
    const context = effectiveConfig.context ?? resolvedClientContext ?? 'default';
    const profiles = opts.loadedConfig.activeProfiles;
    const profileKey = profiles.length > 0 ? profiles.join(',') : 'default';

    const isLocalOrExistingStorage =
      effectiveConfig.script.storage === 'local' ||
      effectiveConfig.script.storage === 'existing-pvc';

    // 1. Run buildCommand (if configured) before script discovery and inspection
    await runScriptBuildCommand(
      {
        scriptConfig: effectiveConfig.script,
        namespace,
        profileKey,
        configDir: opts.loadedConfig.configDir,
        skipBuild: opts.skipBuild,
        isLocalOrExistingStorage,
        timer,
      },
      deps,
    );

    // 2. Resolve script path (fix B10)
    const scriptPath = await timer.measure('script.resolve', () =>
      resolveScriptPath(
        {
          scriptArg: opts.scriptArg,
          dir: opts.dir,
          cwd,
          configScriptDir: effectiveConfig.script.dir,
          configDir: opts.loadedConfig.configDir,
          include: effectiveConfig.script.include,
          exclude: effectiveConfig.script.exclude,
          storageStrategy: effectiveConfig.script.storage,
        },
        deps,
      ),
    );
    const scriptName = path.basename(scriptPath);
    const runName = deriveRunName(scriptPath, opts.runName);

    // 2. Load & resolve env vars (fix B2)
    const { resolvedEnv, envAtBuildMap } = resolveEnvForDeploy(
      effectiveConfig,
      {
        cwd,
        envFile: opts.envFile,
        envFlags: opts.envFlags,
        envAtBuild: opts.envAtBuild,
      },
      warnings,
    );

    // 3. Parallel Local (inspect + signals + probe archive) & Kubernetes (capabilities + capacity snapshot)
    const inspectFn = deps.inspectScript ?? inspectScript;
    const signalsFn = deps.detectScriptSourceSignals ?? detectScriptSourceSignals;
    const archiveFn = deps.buildScriptArchive ?? buildScriptArchive;
    const canInspectLocally = !isLocalOrExistingStorage || existsSync(scriptPath);

    interface LocalBranchResult {
      inspect: K6InspectResult;
      signals: ScriptSourceSignals;
      codeHash: string;
      optionsHash: string;
      probeArchiveSize: number;
    }

    interface K8sBranchResult {
      capabilities?: Partial<ClusterCapabilities>;
      snapshot?: CapacitySnapshot;
      offlineDegraded: boolean;
      offlineWarning?: string;
    }

    const runLocalBranch = async (): Promise<LocalBranchResult> => {
      if (!canInspectLocally) {
        const inspect: K6InspectResult = {};
        const signals: ScriptSourceSignals = {
          hasDefaultExport: true,
          exportedFunctions: [],
          hasSetup: false,
          hasTeardown: false,
          hasHandleSummary: false,
          usesOpenWithoutSharedArray: false,
        };
        const fb = extractArchiveSizeAndHashesFallback(scriptPath, inspect);
        return {
          inspect,
          signals,
          codeHash: fb.codeHash,
          optionsHash: fb.optionsHash,
          probeArchiveSize: 0,
        };
      }

      const inspectTask = timer.measure('script.k6Inspect', () =>
        inspectFn(scriptPath, {
          binary: effectiveConfig.k6.binary,
          envAtBuild: envAtBuildMap,
        }),
      );
      const signalsTask = timer.measure('script.signals', () => signalsFn(scriptPath));

      if (!isLocalOrExistingStorage) {
        const probeTask = (async () => {
          let probePath: string | null = null;
          try {
            const probe = await timer.measure('script.probeArchive', () =>
              archiveFn(scriptPath, {
                binary: effectiveConfig.k6.binary,
                envAtBuild: envAtBuildMap,
                wrapSummary: false,
                timer,
              }),
            );
            probePath = probe.archivePath;
            return {
              codeHash: probe.codeHash,
              optionsHash: probe.optionsHash,
              probeArchiveSize: probe.archiveSize,
            };
          } finally {
            if (probePath) {
              await fs.rm(probePath, { force: true }).catch(() => undefined);
            }
          }
        })();

        // Settle all local tasks so probe archive cleanup finishes even if inspect rejects
        const [inspectRes, signalsRes, probeRes] = await Promise.allSettled([
          inspectTask,
          signalsTask,
          probeTask,
        ]);
        if (inspectRes.status === 'rejected') throw inspectRes.reason;
        if (signalsRes.status === 'rejected') throw signalsRes.reason;
        if (probeRes.status === 'rejected') throw probeRes.reason;

        return {
          inspect: inspectRes.value,
          signals: signalsRes.value,
          codeHash: probeRes.value.codeHash,
          optionsHash: probeRes.value.optionsHash,
          probeArchiveSize: probeRes.value.probeArchiveSize,
        };
      }

      const [inspectRes, signalsRes] = await Promise.allSettled([inspectTask, signalsTask]);
      if (inspectRes.status === 'rejected') throw inspectRes.reason;
      if (signalsRes.status === 'rejected') throw signalsRes.reason;

      const fb = extractArchiveSizeAndHashesFallback(scriptPath, inspectRes.value);
      return {
        inspect: inspectRes.value,
        signals: signalsRes.value,
        codeHash: fb.codeHash,
        optionsHash: fb.optionsHash,
        probeArchiveSize: 0,
      };
    };

    const runK8sBranch = async (): Promise<K8sBranchResult> => {
      if (!opts.client || opts.evaluateCapacity === false) {
        return {
          capabilities: opts.capabilities,
          snapshot: undefined,
          offlineDegraded: false,
        };
      }

      const client = opts.client;
      try {
        // K1: Detect cluster capabilities unless pre-supplied
        let detectedCapabilities: Partial<ClusterCapabilities>;
        if (opts.capabilities) {
          detectedCapabilities = opts.capabilities;
        } else {
          const detectCaps = deps.detectClusterCapabilities ?? detectClusterCapabilities;
          detectedCapabilities = await timer.measure('k8s.capabilities', () =>
            detectCaps(client, namespace, {
              probeMetricsServer: false,
              timer,
            }),
          );

          // If all capability checks returned false, verify cluster reachability
          if (opts.degradeOfflineOnClusterError) {
            const anyTrue = Object.values(detectedCapabilities).some(Boolean);
            if (!anyTrue) {
              await client.listTestRuns(namespace, undefined, { limit: 1 });
            }
          }
        }

        // K2: Prefetch capacity snapshot unless evaluateClusterCapacity is injected (mocked)
        let snapshot: CapacitySnapshot | undefined;
        if (effectiveConfig.auto.capacityCheck !== 'off' && !deps.evaluateClusterCapacity) {
          snapshot = await timer.measure('k8s.capacity.fetch', () =>
            fetchClusterCapacitySnapshot({
              namespace,
              capabilities: detectedCapabilities,
              client,
              timer,
            }),
          );
        }

        return {
          capabilities: detectedCapabilities,
          snapshot,
          offlineDegraded: false,
        };
      } catch (err) {
        if (opts.degradeOfflineOnClusterError) {
          const detail = err instanceof Error ? err.message : String(err);
          return {
            capabilities: undefined,
            snapshot: undefined,
            offlineDegraded: true,
            offlineWarning: `Could not connect to cluster (${detail}); showing offline plan without capacity check.`,
          };
        }
        throw err;
      }
    };

    const outStream = opts.outputStream ?? process.stderr;
    const checkTTY = deps.isTTY ?? isTTY;
    const loggerCfg = getLoggerConfig();
    const shouldShowSpinner =
      checkTTY() &&
      Boolean((outStream as NodeJS.WriteStream).isTTY) &&
      loggerCfg.level === 'info' &&
      !isStructuredOutput(loggerCfg.outputFormat);

    const spinner = shouldShowSpinner
      ? createSpinner(
          opts.client && opts.evaluateCapacity !== false
            ? 'Inspecting script & checking cluster capacity...'
            : 'Inspecting script...',
          { stream: outStream, isTTY: true },
        ).start()
      : null;

    let localSettled: PromiseSettledResult<LocalBranchResult>;
    let k8sSettled: PromiseSettledResult<K8sBranchResult>;
    try {
      [localSettled, k8sSettled] = await Promise.allSettled([runLocalBranch(), runK8sBranch()]);
    } finally {
      spinner?.stop();
    }

    if (localSettled.status === 'rejected') {
      throw localSettled.reason;
    }
    if (k8sSettled.status === 'rejected') {
      throw k8sSettled.reason;
    }

    const { inspect, signals, codeHash, optionsHash, probeArchiveSize } = localSettled.value;
    const k8sResult = k8sSettled.value;
    let capabilities: Partial<ClusterCapabilities> | undefined = k8sResult.capabilities;

    if (k8sResult.offlineWarning) {
      warnings.push(k8sResult.offlineWarning);
      logger.warn(k8sResult.offlineWarning);
    }

    // 4. Normalize scenarios & apply --scale / --max-duration
    let effectiveScenarios = normalizeScenarios(inspect);
    if (opts.scale !== undefined) {
      effectiveScenarios = applyScaleToScenarios(effectiveScenarios, opts.scale);
    }

    let maxDurationSec: number | undefined;
    if (opts.maxDuration !== undefined) {
      maxDurationSec = parseDurationToSeconds(opts.maxDuration);
      effectiveScenarios = applyMaxDurationToScenarios(effectiveScenarios, maxDurationSec);
    }

    // 5. Query local HistoryStore under composite key (codeHash, context, namespace, profileKey)
    const historyStore = opts.historyStore ?? new HistoryStore();
    const bestHistory = await timer.measure('history.lookup', () =>
      historyStore
        .getBestMeasurement(
          { codeHash, context, namespace, profileKey },
          effectiveConfig.auto.historyMaxAgeDays,
        )
        .catch(() => null),
    );

    const podResourceHints = bestHistory?.podMetrics
      ? {
          ...(bestHistory.podMetrics.memoryBytesPerVU !== undefined
            ? {
                memoryBytesPerVU: bestHistory.podMetrics.memoryBytesPerVU,
                memorySource: bestHistory.source,
              }
            : {}),
          ...(bestHistory.podMetrics.cpuCoresPerIterPerSec !== undefined
            ? {
                cpuCoresPerIterPerSec: bestHistory.podMetrics.cpuCoresPerIterPerSec,
                cpuSource: bestHistory.source,
              }
            : {}),
        }
      : undefined;

    // 6. Calculate auto-sizing execution plan
    const explicitDuration = parseIterationDurationFlag(opts.iterationDuration);
    const autoEnabled = Boolean(opts.smart);
    const effectiveParallelism = autoEnabled
      ? opts.parallelism
      : (opts.parallelism ?? effectiveConfig.parallelism);

    const plan = await timer.measure('auto.calculate', () =>
      calculateSmartPlan({
        inspect,
        scenarios: effectiveScenarios,
        smartConfig: effectiveConfig.auto,
        smartEnabled: autoEnabled,
        parallelism: effectiveParallelism,
        explicitDuration:
          explicitDuration.global !== undefined || Object.keys(explicitDuration.byScenario).length > 0
            ? explicitDuration
            : undefined,
        historyMeasurements: bestHistory?.measurements,
        podResourceHints,
        runnerResources: effectiveConfig.runner.resources,
        hasSetup: signals.hasSetup,
        hasTeardown: signals.hasTeardown,
        usesOpenWithoutSharedArray: signals.usesOpenWithoutSharedArray,
        hasExternalOutput: Boolean(effectiveConfig.output.prometheus?.serverUrl),
      }),
    );

    // 7. Cluster capacity evaluation (CPU-only when snapshot was prefetched in Step 3)
    let capacity: CapacityEvaluationResult | null = null;

    if (opts.client && opts.evaluateCapacity !== false && !k8sResult.offlineDegraded) {
      const client = opts.client;
      const resolvedCapabilities = capabilities ?? {};
      const evalCap = deps.evaluateClusterCapacity ?? evaluateClusterCapacity;
      try {
        capacity = await timer.measure('k8s.capacity', () =>
          evalCap({
            plan,
            runnerSpec: {
              resources: effectiveConfig.runner.resources,
              nodeSelector: effectiveConfig.runner.nodeSelector,
              tolerations: effectiveConfig.runner.tolerations,
              affinity: effectiveConfig.runner.affinity,
              separate: effectiveConfig.k6.separate,
            },
            namespace,
            capabilities: resolvedCapabilities,
            client,
            capacityCheck: effectiveConfig.auto.capacityCheck,
            autoscaling: effectiveConfig.cluster.autoscaling,
            currentUser: opts.loadedConfig.user,
            separate: effectiveConfig.k6.separate,
            maxVUsPerPod: effectiveConfig.auto.maxVUsPerPod,
            prefetchedSnapshot: k8sResult.snapshot,
            timer,
          }),
        );
      } catch (err) {
        if (opts.degradeOfflineOnClusterError && err instanceof ClusterError) {
          const msg = `Could not connect to cluster (${err.message}); showing offline plan without capacity check.`;
          warnings.push(msg);
          logger.warn(msg);
          capabilities = undefined;
          capacity = null;
        } else {
          throw err;
        }
      }
    }

    // 8. Build TestRun manifest
    const storageStrategy = resolveStorageStrategy(
      effectiveConfig.script.storage,
      probeArchiveSize,
    );
    const needsWrapper = !isLocalOrExistingStorage;
    const archiveFilename = isLocalOrExistingStorage
      ? scriptName
      : `archive-${runName}.tar`;

    const manifestResult = await timer.measure('manifest.build', () =>
      buildTestRunManifest({
        runName,
        namespace,
        config: effectiveConfig,
        parallelism: plan.parallelism,
        storageStrategy,
        archiveSizeBytes: probeArchiveSize,
        archiveFilename,
        localFilePath: storageStrategy === 'local' ? scriptPath : undefined,
        scriptName,
        scriptPath,
        scriptHash: codeHash,
        optionsHash,
        user: opts.loadedConfig.user,
        profiles,
        k6ctlVersion: opts.k6ctlVersion ?? '2.1.2',
        smartPlanSummary: buildSmartPlanSummaryAnnotation(plan),
        extraLabels: opts.extraLabels,
        resolvedEnv,
        tags: opts.tags,
        extraArgs: opts.extraArgs,
        capabilities,
        wrapperActive: needsWrapper,
        runnerResourcesOverride: plan.podResources
          ? {
              requests: plan.podResources.requests,
              limits: plan.podResources.limits,
            }
          : undefined,
        // Never delegate cleanup to k6-operator when waiting (must read exit codes/logs first — §8.2)
        operatorCleanupPost: false,
      }),
    );

    warnings.push(...manifestResult.warnings);

    return {
      runName,
      namespace,
      context,
      scriptPath,
      scriptName,
      codeHash,
      optionsHash,
      profileKey,
      profiles,
      inspect,
      signals,
      effectiveScenarios,
      plan,
      capabilities,
      capacity,
      manifestResult,
      resolvedEnv,
      storageStrategy: manifestResult.storageStrategy,
      historySourceInfo: bestHistory
        ? { source: bestHistory.source, recordedAt: bestHistory.recordedAt }
        : null,
      scaleFactor: opts.scale,
      maxDurationSec,
      warnings,
      needsWrapper,
      isLocalOrExistingStorage,
    };
  } finally {
    timer.logSummary('prepareRunPlan');
  }
}

/**
 * Full run deployment lifecycle (§8, §9.7, §10, §11, §12, fix B6):
 * plan -> capacity check (+ interactive alternatives in TTY) -> smart confirmation ->
 * preRun hooks -> final archive & storage upload -> TestRun + ownerReferences (rollback on error) -> waitForRun.
 */
export async function executeRun(
  opts: DeployOptions,
  deps: DeployDependencies = {},
): Promise<DeployRunResult> {
  const yes = opts.yes ?? opts.loadedConfig.runtime.yes;
  const outStream = opts.outputStream ?? process.stderr;
  const checkTTY = deps.isTTY ?? isTTY;
  const confirmFn = deps.confirmPrompt ?? confirmPrompt;
  const selectFn = deps.selectPrompt ?? selectPrompt;
  const runHooksFn = deps.executeHooks ?? executeHooks;
  const archiveFn = deps.buildScriptArchive ?? buildScriptArchive;
  const waitFn = deps.waitForRun ?? waitForRun;

  let currentOpts: DeployOptions = { ...opts };
  let planData = await prepareRunPlan(currentOpts, deps);

  if (opts.dryRun) {
    return {
      planData,
      dryRun: true,
    };
  }

  const client = opts.client;
  if (!client) {
    throw new ClusterError('Kubernetes client is required to deploy a TestRun.');
  }

  // 1. Capacity blocking check (§9.7)
  while (planData.capacity?.shouldBlock) {
    outStream.write(`${formatCapacityFailure(planData.capacity)}\n`);

    const actionableAlts = planData.capacity.alternatives.filter(
      (alt) => alt.kind === 'reduce-tolerance' || alt.kind === 'larger-pods',
    );

    if (checkTTY() && !yes && actionableAlts.length > 0) {
      const choices: PromptChoice<CapacityAlternative | 'abort'>[] = [
        ...actionableAlts.map((alt) => ({
          name: alt.description,
          value: alt,
        })),
        {
          name: 'Abort deployment',
          value: 'abort' as const,
        },
      ];

      const selected = await selectFn('Cluster capacity exceeded. Choose an alternative:', choices);
      if (selected === 'abort') {
        throw new CapacityError('Deployment aborted due to insufficient cluster capacity.', {
          details: {
            requestedPods: planData.capacity.requestedPods,
            maxPodsFittable: planData.capacity.maxPodsFittable,
            reasons: planData.capacity.reasons,
          },
        });
      }

      const retainedCaps = planData.capabilities ?? currentOpts.capabilities;
      if (selected.kind === 'reduce-tolerance' && selected.suggestedTolerance !== undefined) {
        currentOpts = {
          ...currentOpts,
          tolerance: selected.suggestedTolerance,
          capabilities: retainedCaps,
          skipBuild: true,
        };
      } else if (selected.kind === 'larger-pods' && selected.suggestedMaxVUsPerPod !== undefined) {
        currentOpts = {
          ...currentOpts,
          capabilities: retainedCaps,
          skipBuild: true,
          loadedConfig: {
            ...currentOpts.loadedConfig,
            config: cloneConfigWithOverrides(currentOpts.loadedConfig.config, {
              maxVUsPerPod: selected.suggestedMaxVUsPerPod,
            }),
          },
        };
      } else {
        currentOpts = { ...currentOpts, capabilities: retainedCaps, skipBuild: true };
      }

      planData = await prepareRunPlan(currentOpts, deps);
      continue;
    }

    throw new CapacityError(
      planData.capacity.reasons.join(' ') ||
        `Plan requires ${planData.capacity.requestedPods} pod(s), exceeding available cluster capacity.`,
      {
        hint:
          planData.capacity.alternatives.length > 0
            ? planData.capacity.alternatives.map((a) => a.description).join(' | ')
            : undefined,
        details: {
          requestedPods: planData.capacity.requestedPods,
          maxPodsFittable: planData.capacity.maxPodsFittable,
          reasons: planData.capacity.reasons,
          alternatives: planData.capacity.alternatives,
        },
      },
    );
  }

  const effectiveConfig = cloneConfigWithOverrides(currentOpts.loadedConfig.config, {
    image: currentOpts.image,
    cleanupPolicy: currentOpts.cleanupPolicy,
    envSecret: currentOpts.envSecret,
    tolerance: currentOpts.tolerance,
    parallelism: currentOpts.parallelism,
  });

  // 2. Auto-sizing confirmation (§9.11)
  if (planData.plan.smartEnabled && effectiveConfig.auto.confirm && !yes) {
    outStream.write(`${formatPlanTable(planData)}\n`);
    const confirmed = await confirmFn('Proceed with this plan and create TestRun?', true, yes);
    if (!confirmed) {
      throw new UserAbortError('Deployment cancelled by user.');
    }
  }

  const deployTimer = new PhaseTimer();
  const { runName, namespace } = planData;
  let localArchivePath: string | null = null;
  let createdConfigMap: string | null = null;
  let createdPVC: string | null = null;
  let createdSecret: string | null = null;
  let testRunCreated = false;
  let createdRun: TestRunResource;

  try {
    // 3. preRun hooks (§12)
    if (!opts.skipHooks && effectiveConfig.hooks.preRun.length > 0) {
      await deployTimer.measure('hooks.preRun', () =>
        runHooksFn(
          effectiveConfig.hooks.preRun,
          {
            scriptPath: planData.scriptPath,
            namespace: planData.namespace,
            parallelism: planData.plan.parallelism,
            profile: planData.profileKey,
            phase: 'preRun',
          },
          { defaultWorkingDir: currentOpts.loadedConfig.configDir },
        ),
      );
    }

    // 4. Build final archive, upload storage, create ephemeral Secret & TestRun, patch ownerReferences
    try {
      let finalManifestResult = planData.manifestResult;
      let archiveBuffer: Buffer | undefined;
      let finalArchiveFilename = planData.scriptName;

      if (!planData.isLocalOrExistingStorage) {
        const shouldModifyScenarios =
          planData.plan.smartEnabled ||
          currentOpts.scale !== undefined ||
          currentOpts.maxDuration !== undefined;

        const envAtBuildMap = currentOpts.envAtBuild
          ? buildBuildTimeEnv(planData.resolvedEnv, true, [])
          : undefined;

        const archive = await deployTimer.measure('script.finalArchive', () =>
          archiveFn(planData.scriptPath, {
            binary: effectiveConfig.k6.binary,
            envAtBuild: envAtBuildMap,
            wrapSummary: planData.needsWrapper,
            summaryMode: effectiveConfig.k6.summaryMode,
            inspectResult: planData.inspect,
            timer: deployTimer,
            ...(shouldModifyScenarios
              ? { metadataModifier: createScenariosMetadataModifier(planData.plan.modifiedScenarios) }
              : {}),
          }),
        );

        localArchivePath = archive.archivePath;
        finalArchiveFilename = archive.archiveFilename;
        archiveBuffer = await fs.readFile(archive.archivePath);

        const finalStorage = resolveStorageStrategy(
          effectiveConfig.script.storage,
          archive.archiveSize,
        );

        finalManifestResult = buildTestRunManifest({
          runName,
          namespace,
          config: effectiveConfig,
          parallelism: planData.plan.parallelism,
          storageStrategy: finalStorage,
          archiveSizeBytes: archive.archiveSize,
          archiveFilename: finalArchiveFilename,
          scriptName: planData.scriptName,
          scriptPath: planData.scriptPath,
          scriptHash: archive.codeHash,
          optionsHash: archive.optionsHash,
          user: currentOpts.loadedConfig.user,
          profiles: planData.profiles,
          k6ctlVersion: currentOpts.k6ctlVersion ?? '2.1.2',
          smartPlanSummary: buildSmartPlanSummaryAnnotation(planData.plan),
          extraLabels: currentOpts.extraLabels,
          resolvedEnv: planData.resolvedEnv,
          tags: currentOpts.tags,
          extraArgs: currentOpts.extraArgs,
          capabilities: planData.capabilities ?? currentOpts.capabilities,
          wrapperActive: planData.needsWrapper,
          runnerResourcesOverride: planData.plan.podResources
            ? {
                requests: planData.plan.podResources.requests,
                limits: planData.plan.podResources.limits,
              }
            : undefined,
          operatorCleanupPost: false,
        });

        planData = {
          ...planData,
          codeHash: archive.codeHash,
          optionsHash: archive.optionsHash,
          manifestResult: finalManifestResult,
          storageStrategy: finalManifestResult.storageStrategy,
        };
      }

      const propagatedLabels = finalManifestResult.manifest.metadata.labels ?? {};
      const annotations = finalManifestResult.manifest.metadata.annotations ?? {};

      if (finalManifestResult.storageStrategy === 'configmap' && finalManifestResult.configMapName && archiveBuffer) {
        await client.createConfigMap(
          finalManifestResult.configMapName,
          namespace,
          finalArchiveFilename,
          archiveBuffer,
          propagatedLabels,
          annotations,
        );
        createdConfigMap = finalManifestResult.configMapName;
      } else if (finalManifestResult.storageStrategy === 'pvc' && finalManifestResult.pvcName && archiveBuffer) {
        await client.createPVCWithArchive({
          name: finalManifestResult.pvcName,
          namespace,
          filename: finalArchiveFilename,
          archiveBuffer,
          storageClass: effectiveConfig.script.pvc.storageClass || undefined,
          accessMode: effectiveConfig.script.pvc.accessMode,
          uploaderImage: effectiveConfig.script.pvc.uploaderImage,
          labels: propagatedLabels,
          annotations,
          runnerPodSpec: effectiveConfig.runner,
        });
        createdPVC = finalManifestResult.pvcName;
      }

      if (finalManifestResult.secretManifest?.metadata?.name) {
        const secretName = finalManifestResult.secretManifest.metadata.name;
        await client.createEphemeralSecret(
          secretName,
          namespace,
          planData.resolvedEnv.literals,
          propagatedLabels,
        );
        createdSecret = secretName;
      }

      createdRun = await client.createTestRun(finalManifestResult.manifest, namespace);
      testRunCreated = true;

      // Patch ownerReferences onto child resources (§7.2)
      if (createdRun.metadata.uid) {
        const owner: OwnerReferenceInput = {
          apiVersion: createdRun.apiVersion,
          kind: createdRun.kind,
          name: createdRun.metadata.name,
          uid: createdRun.metadata.uid,
        };
        if (createdConfigMap) {
          await client.patchOwnerReference('ConfigMap', createdConfigMap, namespace, owner);
        }
        if (createdPVC) {
          await client.patchOwnerReference('PersistentVolumeClaim', createdPVC, namespace, owner);
        }
        if (createdSecret) {
          await client.patchOwnerReference('Secret', createdSecret, namespace, owner);
        }
      }
    } catch (err) {
      // Rollback any storage/secret resources created before TestRun creation failed (fix B6)
      if (!testRunCreated) {
        if (createdConfigMap) {
          await client.deleteConfigMap(createdConfigMap, namespace).catch(() => undefined);
        }
        if (createdPVC) {
          await client.deletePVC(createdPVC, namespace).catch(() => undefined);
        }
        if (createdSecret) {
          await client.deleteSecret(createdSecret, namespace).catch(() => undefined);
        }
      }
      throw err;
    } finally {
      // Always remove local temporary .tar archive (fix B6)
      if (localArchivePath) {
        await fs.rm(localArchivePath, { force: true }).catch(() => undefined);
      }
    }
  } finally {
    deployTimer.logSummary('executeRun.deploy');
  }

  // 5. Optionally wait / follow
  let waitResult;
  if (opts.wait || opts.follow) {
    const kc: k8s.KubeConfig = opts.kc ?? client.getKubeConfig();
    const timeoutSec =
      opts.timeout !== undefined
        ? parseDurationToSeconds(opts.timeout)
        : planData.plan.timeline.recommendedWaitTimeoutSec;
    const startupTimeoutSec =
      opts.startupTimeout !== undefined
        ? parseDurationToSeconds(opts.startupTimeout)
        : undefined;

    waitResult = await waitFn(client, kc, {
      run: createdRun,
      namespace,
      capabilities: planData.capabilities ?? opts.capabilities,
      config: effectiveConfig,
      currentUser: currentOpts.loadedConfig.user,
      totalDurationSec: planData.plan.timeline.totalDurationSec,
      startupTimeoutSec,
      timeoutSec,
      cleanupPolicy: effectiveConfig.cleanupPolicy,
      stopOnInterrupt: Boolean(opts.stopOnInterrupt),
      followLogs: Boolean(opts.follow),
      hooks: opts.skipHooks ? [] : effectiveConfig.hooks.postRun,
      hookContextBase: {
        scriptPath: planData.scriptPath,
        namespace,
        parallelism: planData.plan.parallelism,
        profile: planData.profileKey,
      },
      historyStore: opts.historyStore ?? new HistoryStore(),
      smartPlan: planData.plan,
      codeHash: planData.codeHash,
      optionsHash: planData.optionsHash,
      profileKey: planData.profileKey,
      scriptPath: planData.scriptPath,
      activeRunContext: planData.context,
      defaultWorkingDir: currentOpts.loadedConfig.configDir,
      outputStream: opts.outputStream,
    });
  }

  return {
    planData,
    createdRun,
    ...(waitResult ? { waitResult } : {}),
    dryRun: false,
  };
}

function buildCalibrationPodMetrics(
  podMetrics: readonly SmartPodMetricSample[] | undefined,
  totalRate: number,
  peakVUs: number,
): HistoryPodMetrics | undefined {
  if (!podMetrics || podMetrics.length === 0) return undefined;

  let peakCpuCores = 0;
  let peakMemoryBytes = 0;
  for (const m of podMetrics) {
    if (m.peakCpuCores !== undefined) peakCpuCores = Math.max(peakCpuCores, m.peakCpuCores);
    if (m.peakMemoryBytes !== undefined) peakMemoryBytes = Math.max(peakMemoryBytes, m.peakMemoryBytes);
  }

  const out: HistoryPodMetrics = {};
  if (peakCpuCores > 0) {
    out.peakCpuCores = Math.round(peakCpuCores * 1000) / 1000;
    if (totalRate > 0) {
      out.cpuCoresPerIterPerSec = Math.round((peakCpuCores / totalRate) * 100000) / 100000;
    }
  }
  if (peakMemoryBytes > 0) {
    out.peakMemoryBytes = Math.round(peakMemoryBytes);
    if (peakVUs > 0) {
      out.memoryBytesPerVU = Math.round(peakMemoryBytes / peakVUs);
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Runs a short single-pod calibration across all arrival-rate scenarios (thresholds & Prometheus
 * stripped), collects K6CTL_SUMMARY + metrics-server data, warns on low samples (< 30) or short
 * duration (< 45s), and saves measurements to HistoryStore under `(codeHash, context, namespace, profileKey)` (§9.8).
 */
export async function executeCalibrate(
  opts: CalibrateOptions,
  deps: DeployDependencies = {},
): Promise<CalibrateResult> {
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const yes = opts.yes ?? opts.loadedConfig.runtime.yes;
  const warnings: string[] = [];

  const inspectFn = deps.inspectScript ?? inspectScript;
  const archiveFn = deps.buildScriptArchive ?? buildScriptArchive;
  const waitFn = deps.waitForRun ?? waitForRun;
  const confirmFn = deps.confirmPrompt ?? confirmPrompt;
  const detectCaps = deps.detectClusterCapabilities ?? detectClusterCapabilities;

  const effectiveConfig = cloneConfigWithOverrides(opts.loadedConfig.config, {
    image: opts.image,
    envSecret: opts.envSecret,
  });

  const namespace = effectiveConfig.namespace;
  const context = effectiveConfig.context ?? opts.client.getCurrentContext();
  const profiles = opts.loadedConfig.activeProfiles;
  const profileKey = profiles.length > 0 ? profiles.join(',') : 'default';

  const timer = opts.timer ?? new PhaseTimer();

  let scriptPath: string;
  let scriptName: string;
  let durationSec: number;
  let capabilities: Partial<ClusterCapabilities>;
  let runName: string;
  let createdRun: TestRunResource;
  let codeHash = '';
  let optionsHash = '';

  try {
    const isLocalOrExistingStorage =
      effectiveConfig.script.storage === 'local' ||
      effectiveConfig.script.storage === 'existing-pvc';

    // 1. Run buildCommand (if configured) before script discovery and inspection
    await runScriptBuildCommand(
      {
        scriptConfig: effectiveConfig.script,
        namespace,
        profileKey,
        configDir: opts.loadedConfig.configDir,
        skipBuild: opts.skipBuild,
        isLocalOrExistingStorage,
        timer,
      },
      deps,
    );

    // 2. Resolve script & env vars
    scriptPath = await timer.measure('script.resolve', () =>
      resolveScriptPath(
        {
          scriptArg: opts.scriptArg,
          dir: opts.dir,
          cwd,
          configScriptDir: effectiveConfig.script.dir,
          configDir: opts.loadedConfig.configDir,
          include: effectiveConfig.script.include,
          exclude: effectiveConfig.script.exclude,
          storageStrategy: 'auto',
        },
        deps,
      ),
    );
    scriptName = path.basename(scriptPath);
    const { resolvedEnv, envAtBuildMap } = resolveEnvForDeploy(
      effectiveConfig,
      {
        cwd,
        envFile: opts.envFile,
        envFlags: opts.envFlags,
        envAtBuild: opts.envAtBuild,
      },
      warnings,
    );

    // 2. Inspect script & build calibration scenarios
    const inspect = await timer.measure('script.k6Inspect', () =>
      inspectFn(scriptPath, {
        binary: effectiveConfig.k6.binary,
        envAtBuild: envAtBuildMap,
      }),
    );
    const baseScenarios = normalizeScenarios(inspect);

    durationSec =
      opts.duration !== undefined
        ? parseDurationToSeconds(opts.duration)
        : DEFAULT_CALIBRATION_DURATION_SEC;

    if (durationSec < MIN_RECOMMENDED_CALIBRATION_DURATION_SEC) {
      const msg = `Calibration duration (${formatDuration(durationSec)}) is below the recommended minimum of 45s for reliable metrics-server sampling.`;
      warnings.push(msg);
      logger.warn(msg);
    }

    const calibrateScenarios = buildCalibrationScenarios(baseScenarios, {
      fraction: opts.fraction ?? DEFAULT_CALIBRATION_FRACTION,
      rate: opts.rate,
      durationSec,
    });

    // 3. Confirm before hitting SUT
    const scenarioSummary = Object.entries(calibrateScenarios)
      .map(([name, s]) => `${name}=${s.rate ?? 1}/s`)
      .join(', ');
    const confirmed = await confirmFn(
      `Calibration will send light load to the SUT (${scenarioSummary}, duration ${formatDuration(durationSec)}, 1 pod). Continue?`,
      false,
      yes,
    );
    if (!confirmed) {
      throw new UserAbortError('Calibration cancelled by user.');
    }

    // 4. Detect capabilities (including metrics-server if available)
    capabilities =
      opts.capabilities ??
      (await timer.measure('k8s.capabilities', () =>
        detectCaps(opts.client, namespace, { probeMetricsServer: true, timer }),
      ));

    runName = opts.runName
      ? deriveRunName(scriptPath, opts.runName)
      : sanitizeRunName(`cal-${path.parse(scriptName).name}`);

    // 5. Build calibration archive & deploy with guaranteed cleanup on failure (fix B6)
    let localArchivePath: string | null = null;
    let createdConfigMap: string | null = null;
    let createdPVC: string | null = null;
    let createdSecret: string | null = null;
    let testRunCreated = false;

    try {
      const archive = await timer.measure('script.calibrateArchive', () =>
        archiveFn(scriptPath, {
          binary: effectiveConfig.k6.binary,
          envAtBuild: envAtBuildMap,
          wrapSummary: true,
          summaryMode: 'disabled',
          inspectResult: inspect,
          calibrateScenarios,
          timer,
        }),
      );
      localArchivePath = archive.archivePath;
      codeHash = archive.codeHash;
      optionsHash = archive.optionsHash;

      const archiveBuffer = await fs.readFile(archive.archivePath);
      const storageStrategy = resolveStorageStrategy(
        effectiveConfig.script.storage === 'local' || effectiveConfig.script.storage === 'existing-pvc'
          ? 'auto'
          : effectiveConfig.script.storage,
        archive.archiveSize,
      );

      const manifestResult = buildTestRunManifest({
        runName,
        namespace,
        config: effectiveConfig,
        parallelism: 1,
        storageStrategy,
        archiveSizeBytes: archive.archiveSize,
        archiveFilename: archive.archiveFilename,
        scriptName,
        scriptPath,
        scriptHash: codeHash,
        optionsHash,
        user: opts.loadedConfig.user,
        profiles,
        k6ctlVersion: opts.k6ctlVersion ?? '2.1.2',
        extraLabels: {
          ...(opts.extraLabels ?? {}),
          'k6ctl.io/calibrate': 'true',
        },
        resolvedEnv,
        tags: opts.tags,
        capabilities,
        wrapperActive: true,
        isCalibration: true,
        operatorCleanupPost: false,
      });

      warnings.push(...manifestResult.warnings);

      const propagatedLabels = manifestResult.manifest.metadata.labels ?? {};
      const annotations = manifestResult.manifest.metadata.annotations ?? {};

      if (manifestResult.storageStrategy === 'configmap' && manifestResult.configMapName) {
        await opts.client.createConfigMap(
          manifestResult.configMapName,
          namespace,
          archive.archiveFilename,
          archiveBuffer,
          propagatedLabels,
          annotations,
        );
        createdConfigMap = manifestResult.configMapName;
      } else if (manifestResult.storageStrategy === 'pvc' && manifestResult.pvcName) {
        await opts.client.createPVCWithArchive({
          name: manifestResult.pvcName,
          namespace,
          filename: archive.archiveFilename,
          archiveBuffer,
          storageClass: effectiveConfig.script.pvc.storageClass || undefined,
          accessMode: effectiveConfig.script.pvc.accessMode,
          uploaderImage: effectiveConfig.script.pvc.uploaderImage,
          labels: propagatedLabels,
          annotations,
          runnerPodSpec: effectiveConfig.runner,
        });
        createdPVC = manifestResult.pvcName;
      }

      if (manifestResult.secretManifest?.metadata?.name) {
        const secretName = manifestResult.secretManifest.metadata.name;
        await opts.client.createEphemeralSecret(
          secretName,
          namespace,
          resolvedEnv.literals,
          propagatedLabels,
        );
        createdSecret = secretName;
      }

      createdRun = await opts.client.createTestRun(manifestResult.manifest, namespace);
      testRunCreated = true;

      if (createdRun.metadata.uid) {
        const owner: OwnerReferenceInput = {
          apiVersion: createdRun.apiVersion,
          kind: createdRun.kind,
          name: createdRun.metadata.name,
          uid: createdRun.metadata.uid,
        };
        if (createdConfigMap) {
          await opts.client.patchOwnerReference('ConfigMap', createdConfigMap, namespace, owner);
        }
        if (createdPVC) {
          await opts.client.patchOwnerReference('PersistentVolumeClaim', createdPVC, namespace, owner);
        }
        if (createdSecret) {
          await opts.client.patchOwnerReference('Secret', createdSecret, namespace, owner);
        }
      }
    } catch (err) {
      if (!testRunCreated) {
        if (createdConfigMap) {
          await opts.client.deleteConfigMap(createdConfigMap, namespace).catch(() => undefined);
        }
        if (createdPVC) {
          await opts.client.deletePVC(createdPVC, namespace).catch(() => undefined);
        }
        if (createdSecret) {
          await opts.client.deleteSecret(createdSecret, namespace).catch(() => undefined);
        }
      }
      throw err;
    } finally {
      if (localArchivePath) {
        await fs.rm(localArchivePath, { force: true }).catch(() => undefined);
      }
    }
  } finally {
    timer.logSummary('executeCalibrate');
  }

  // 6. Wait for calibration run to finish (always clean up the temporary TestRun)
  const kc: k8s.KubeConfig = opts.kc ?? opts.client.getKubeConfig();
  const waitResult = await waitFn(opts.client, kc, {
    run: createdRun,
    namespace,
    capabilities,
    config: effectiveConfig,
    currentUser: opts.loadedConfig.user,
    totalDurationSec: durationSec,
    startupTimeoutSec:
      opts.startupTimeout !== undefined ? parseDurationToSeconds(opts.startupTimeout) : undefined,
    timeoutSec:
      opts.timeout !== undefined
        ? parseDurationToSeconds(opts.timeout)
        : Math.max(180, Math.ceil(durationSec + 180)),
    cleanupPolicy: 'always',
    stopOnInterrupt: opts.stopOnInterrupt ?? true,
    followLogs: false,
    outputStream: opts.outputStream,
  });

  if (waitResult.exitCode !== ExitCode.OK) {
    throw new ScriptError(
      `Calibration run "${runName}" did not succeed (exit ${waitResult.exitCode}${waitResult.failureReason ? `: ${waitResult.failureReason}` : ''}).`,
      {
        details: { runName, exitCode: waitResult.exitCode, result: waitResult.result },
      },
    );
  }

  const aggregated = waitResult.aggregated;
  if (!aggregated || Object.keys(aggregated.scenarios).length === 0) {
    throw new ScriptError(
      `Calibration run "${runName}" finished without K6CTL_SUMMARY metrics in runner logs.`,
    );
  }

  // 7. Extract scenario measurements, check low samples (< 30), and persist to HistoryStore
  const scenarioStats: Record<string, HistoryScenarioStats> = {};
  const lowSampleScenarios: Array<{ name: string; samples: number }> = [];
  let totalRate = 0;

  for (const [name, scn] of Object.entries(aggregated.scenarios)) {
    if (!scn.iter) continue;
    scenarioStats[name] = {
      avgSec: Math.round((scn.iter.avgMs / 1000) * 10000) / 10000,
      p50Sec: Math.round((scn.iter.medMs / 1000) * 10000) / 10000,
      p95Sec: Math.round((scn.iter.p95Ms / 1000) * 10000) / 10000,
      p99Sec: Math.round((scn.iter.p99Ms / 1000) * 10000) / 10000,
      maxSec: Math.round((scn.iter.maxMs / 1000) * 10000) / 10000,
      samples: scn.iterations,
      rate: scn.rate,
      dropped: scn.dropped,
    };
    totalRate += scn.rate;

    if (scn.iterations < MIN_CALIBRATION_SAMPLES) {
      lowSampleScenarios.push({ name, samples: scn.iterations });
      const msg = `Scenario "${name}" recorded only ${scn.iterations} iterations (< ${MIN_CALIBRATION_SAMPLES}); p95 latency may be statistically noisy.`;
      warnings.push(msg);
      logger.warn(msg);
    }
  }

  if (Object.keys(scenarioStats).length === 0) {
    throw new ScriptError(
      `Calibration run "${runName}" produced no iteration duration measurements.`,
    );
  }

  const podMetrics = buildCalibrationPodMetrics(
    waitResult.podMetrics,
    totalRate,
    aggregated.peakVUs,
  );

  const historyStore = opts.historyStore ?? new HistoryStore();
  const historyRecord = await historyStore.saveCalibration(
    { codeHash, context, namespace, profileKey },
    {
      durationSec,
      scenarios: scenarioStats,
      podMetrics,
      scriptName,
    },
  );

  warnings.push(
    'Note: low-load calibration latency is optimistic compared to full load; k6ctl auto uses --tolerance to absorb SUT degradation.',
  );

  return {
    runName,
    namespace,
    codeHash,
    profileKey,
    durationSec,
    scenarios: scenarioStats,
    ...(podMetrics ? { podMetrics } : {}),
    lowSampleScenarios,
    warnings,
    historyRecord,
    waitResult,
  };
}
