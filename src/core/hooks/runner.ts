import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { ExitCode, K6ctlError } from '../errors';
import { parseDurationToSeconds } from '../units';
import { gray } from '../../ui/colors';
import { getLoggerConfig, logger } from '../../ui/logger';

export type HookPhase = 'build' | 'preRun' | 'postRun';
export type HookRunOutcome = 'passed' | 'failed' | 'stopped' | 'error' | 'timeout';

export interface HookDefinition {
  name: string;
  command: string;
  workingDir?: string;
  timeout?: string | number;
  continueOnError?: boolean;
}

export interface HookExecutionContext {
  scriptPath?: string;
  namespace: string;
  parallelism?: number;
  profile: string;
  phase: HookPhase;
  runName?: string;
  result?: HookRunOutcome;
  exitCode?: number;
  durationSeconds?: number;
  summaryFile?: string;
}

export interface HookResult {
  name: string;
  phase: HookPhase;
  success: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  error?: string;
}

export interface ExecuteHooksOptions {
  defaultWorkingDir?: string;
  stream?: NodeJS.WritableStream;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT = '60s';
const DEFAULT_KILL_GRACE_MS = 3_000;

function buildHookEnv(
  context: HookExecutionContext,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    K6CTL_NAMESPACE: context.namespace,
    K6CTL_PROFILE: context.profile,
    K6CTL_HOOK_PHASE: context.phase,
  };

  if (context.scriptPath !== undefined) {
    env.K6CTL_SCRIPT_PATH = context.scriptPath;
  }
  if (context.parallelism !== undefined) {
    env.K6CTL_PARALLELISM = String(context.parallelism);
  }

  if (context.phase === 'postRun') {
    if (context.runName !== undefined) {
      env.K6CTL_RUN_NAME = context.runName;
    }
    if (context.result !== undefined) {
      env.K6CTL_RESULT = context.result;
    }
    if (context.exitCode !== undefined) {
      env.K6CTL_EXIT_CODE = String(context.exitCode);
    }
    if (context.durationSeconds !== undefined) {
      env.K6CTL_DURATION = String(context.durationSeconds);
    }
    if (context.summaryFile !== undefined) {
      env.K6CTL_SUMMARY_FILE = context.summaryFile;
    }
  }

  return env;
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct child signal if process group already exited
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if process already exited
  }
}

function createLineForwarder(
  hookName: string,
  stream: NodeJS.WritableStream,
  suppress: boolean,
): { push: (chunk: Buffer | string) => void; flush: () => void } {
  let remainder = '';
  const prefix = `${gray(`[hook:${hookName}]`)} `;

  const emitLine = (line: string): void => {
    if (!suppress) {
      stream.write(`${prefix}${line}\n`);
    }
  };

  return {
    push(chunk: Buffer | string): void {
      remainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const parts = remainder.split(/\r?\n/);
      remainder = parts.pop() ?? '';
      for (const line of parts) {
        emitLine(line);
      }
    },
    flush(): void {
      if (remainder.length > 0) {
        emitLine(remainder);
        remainder = '';
      }
    },
  };
}

function resolveHookCwd(hook: HookDefinition, defaultWorkingDir?: string): string {
  const baseDir = defaultWorkingDir ? path.resolve(defaultWorkingDir) : process.cwd();
  if (!hook.workingDir) {
    return baseDir;
  }
  return path.isAbsolute(hook.workingDir)
    ? hook.workingDir
    : path.resolve(baseDir, hook.workingDir);
}

async function runSingleHook(
  hook: HookDefinition,
  context: HookExecutionContext,
  opts: ExecuteHooksOptions,
): Promise<HookResult> {
  const startMs = Date.now();
  const timeoutInput = hook.timeout ?? DEFAULT_TIMEOUT;
  const timeoutSec = parseDurationToSeconds(timeoutInput);
  const timeoutMs = timeoutSec > 0 ? Math.max(1, Math.round(timeoutSec * 1000)) : 0;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  const cwd = resolveHookCwd(hook, opts.defaultWorkingDir);
  const env = buildHookEnv(context, opts.env ?? process.env);
  const loggerCfg = getLoggerConfig();
  const outputStream = opts.stream ?? loggerCfg.stream;
  const suppress = !opts.stream && loggerCfg.level === 'silent';

  return await new Promise<HookResult>((resolve) => {
    let timedOut = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const stdoutForwarder = createLineForwarder(hook.name, outputStream, suppress);
    const stderrForwarder = createLineForwarder(hook.name, outputStream, suppress);

    const clearTimers = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: Error,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      stdoutForwarder.flush();
      stderrForwarder.flush();

      const durationMs = Date.now() - startMs;
      const success = !timedOut && !spawnError && exitCode === 0;
      let error: string | undefined;

      if (!success) {
        if (timedOut) {
          error = `Hook "${hook.name}" (${context.phase}) timed out after ${timeoutInput}.`;
        } else if (spawnError) {
          error = `Hook "${hook.name}" (${context.phase}) failed to execute: ${spawnError.message}`;
        } else if (signal) {
          error = `Hook "${hook.name}" (${context.phase}) was terminated by signal ${signal}.`;
        } else {
          error = `Hook "${hook.name}" (${context.phase}) exited with code ${exitCode}.`;
        }
      }

      resolve({
        name: hook.name,
        phase: context.phase,
        success,
        exitCode,
        signal,
        timedOut,
        durationMs,
        ...(error ? { error } : {}),
      });
    };

    const child = spawn(hook.command, {
      shell: true,
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutForwarder.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrForwarder.push(chunk);
    });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, 'SIGTERM');

        killTimer = setTimeout(() => {
          killProcessTree(child, 'SIGKILL');
        }, killGraceMs);
        if (typeof killTimer.unref === 'function') {
          killTimer.unref();
        }
      }, timeoutMs);
      if (typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
      }
    }

    child.once('error', (err: Error) => {
      finish(null, null, err);
    });

    child.once('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

/**
 * Executes lifecycle hooks sequentially with live line-prefixed output on stderr,
 * real timeout enforcement (SIGTERM -> SIGKILL), and §12 context environment variables (fix B12).
 */
export async function executeHooks(
  hooks: readonly HookDefinition[],
  context: HookExecutionContext,
  opts: ExecuteHooksOptions = {},
): Promise<HookResult[]> {
  if (!hooks || hooks.length === 0) {
    return [];
  }

  const results: HookResult[] = [];

  for (const hook of hooks) {
    logger.info(`Running ${context.phase} hook "${hook.name}"...`);
    const result = await runSingleHook(hook, context, opts);
    results.push(result);

    if (!result.success) {
      const errMessage = result.error ?? `Hook "${hook.name}" (${context.phase}) failed.`;
      if (hook.continueOnError) {
        logger.warn(`${errMessage} Continuing because continueOnError is enabled.`);
        continue;
      }

      throw new K6ctlError(errMessage, {
        exitCode: ExitCode.ERROR,
        details: {
          hook: hook.name,
          phase: context.phase,
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
        },
      });
    }
  }

  return results;
}
