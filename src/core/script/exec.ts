import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { ScriptError } from '../errors';
import type { K6InspectResult } from './types';

const EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const SEMVER_REGEX = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;

export interface K6ExecOptions {
  binary?: string;
  envAtBuild?: Record<string, string>;
}

interface ExecResult {
  stdout: string;
  stderr: string;
}

function execFileNoShell(binary: string, args: string[]): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        encoding: 'utf8',
        maxBuffer: EXEC_MAX_BUFFER_BYTES,
        shell: false,
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = err as Error & {
            code?: string | number;
            stdout?: string;
            stderr?: string;
          };
          enriched.stdout = stdout;
          enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function buildEnvArgs(envAtBuild?: Record<string, string>): string[] {
  if (!envAtBuild) {
    return [];
  }
  const args: string[] = [];
  for (const [key, value] of Object.entries(envAtBuild)) {
    args.push('-e', `${key}=${value}`);
  }
  return args;
}

function toK6ExecError(
  err: unknown,
  binary: string,
  action: string,
  scriptPath?: string,
): ScriptError {
  const e = err as Error & { code?: string | number; stderr?: string; stdout?: string };
  if (e.code === 'ENOENT') {
    return new ScriptError(`k6 binary "${binary}" not found while running ${action}.`, {
      hint: 'Install k6 locally or configure a custom path via k6.binary / K6CTL_BINARY.',
      cause: err,
    });
  }

  const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
  const detail = stderr || e.message || 'Unknown error';
  const isTsModuleError =
    detail.includes('The moduleSpecifier') &&
    (detail.includes("couldn't be found") || detail.includes('has no scheme')) &&
    (Boolean(scriptPath?.toLowerCase().endsWith('.ts')) || detail.includes('.ts'));

  return new ScriptError(`k6 ${action} failed: ${detail}`, {
    ...(isTsModuleError
      ? {
          hint: 'k6 native TypeScript requires explicit file extensions in relative imports (e.g. "./file.ts") and does not resolve tsconfig paths or node_modules. If this project uses a bundler (webpack/esbuild), run the compiled JS output or configure "script.dir" and "script.buildCommand" in k6ctl.yaml.',
        }
      : {}),
    cause: err,
  });
}

export async function getK6Version(binary = 'k6'): Promise<string> {
  let result: ExecResult;
  try {
    result = await execFileNoShell(binary, ['version']);
  } catch (err) {
    throw toK6ExecError(err, binary, 'version');
  }

  const combined = `${result.stdout}\n${result.stderr}`.trim();
  const match = SEMVER_REGEX.exec(combined);
  if (!match) {
    throw new ScriptError(`Unable to parse k6 version from output: "${combined}"`, {
      hint: 'Verify that k6.binary points to a valid k6 executable.',
    });
  }

  return match[1];
}

export async function inspectScript(
  scriptPath: string,
  opts: K6ExecOptions = {},
): Promise<K6InspectResult> {
  if (!existsSync(scriptPath)) {
    throw new ScriptError(`Script file not found: "${scriptPath}"`);
  }

  const binary = opts.binary ?? 'k6';
  const args = ['inspect', '--execution-requirements', ...buildEnvArgs(opts.envAtBuild), scriptPath];

  let result: ExecResult;
  try {
    result = await execFileNoShell(binary, args);
  } catch (err) {
    throw toK6ExecError(err, binary, 'inspect', scriptPath);
  }

  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    return parsed as K6InspectResult;
  } catch (err) {
    throw new ScriptError(`Failed to parse k6 inspect JSON output for "${scriptPath}".`, {
      hint: result.stderr.trim() || undefined,
      cause: err,
    });
  }
}

export async function runK6Archive(
  inputScriptPath: string,
  outputTarPath: string,
  opts: K6ExecOptions = {},
): Promise<void> {
  if (!existsSync(inputScriptPath)) {
    throw new ScriptError(`Script file not found: "${inputScriptPath}"`);
  }

  const binary = opts.binary ?? 'k6';
  const args = ['archive', ...buildEnvArgs(opts.envAtBuild), '-O', outputTarPath, inputScriptPath];

  try {
    await execFileNoShell(binary, args);
  } catch (err) {
    throw toK6ExecError(err, binary, 'archive', inputScriptPath);
  }

  if (!existsSync(outputTarPath)) {
    throw new ScriptError(`k6 archive did not produce expected archive file: "${outputTarPath}"`);
  }
}
