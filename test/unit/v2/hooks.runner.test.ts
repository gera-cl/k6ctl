import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { ExitCode, K6ctlError } from '../../../src/core/errors';
import { executeHooks, type HookExecutionContext } from '../../../src/core/hooks/runner';
import { setColorEnabled } from '../../../src/ui/colors';
import { configureLogger } from '../../../src/ui/logger';

function captureStream(): { stream: PassThrough; getText: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  });
  return {
    stream,
    getText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('hooks runner (§12, fix B12)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-hooks-test-'));
    setColorEnabled(false);
    configureLogger({ stream: new PassThrough(), level: 'info', noColor: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    configureLogger({ stream: process.stderr, level: 'info', noColor: false });
  });

  test('streams live stdout and stderr prefixed with [hook:<name>] to target stream without touching stdout', async () => {
    const cap = captureStream();
    const logCap = captureStream();
    configureLogger({ stream: logCap.stream, level: 'info', noColor: true });

    const ctx: HookExecutionContext = {
      scriptPath: '/repo/tests/checkout.js',
      namespace: 'perf',
      parallelism: 4,
      profile: 'preprod,smoke',
      phase: 'preRun',
    };

    const results = await executeHooks(
      [
        {
          name: 'build',
          command: `node -e "console.log('line-1'); console.error('err-2'); process.stdout.write('partial-3')"`,
          timeout: '10s',
        },
      ],
      ctx,
      { defaultWorkingDir: tmpDir, stream: cap.stream },
    );

    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(results[0].exitCode).toBe(0);
    expect(results[0].timedOut).toBe(false);

    const output = cap.getText();
    expect(output).toContain('[hook:build] line-1\n');
    expect(output).toContain('[hook:build] err-2\n');
    expect(output).toContain('[hook:build] partial-3\n');
  });

  test('exports exact §12 K6CTL_* environment variables for preRun and postRun', async () => {
    const capPre = captureStream();
    const preOutFile = path.join(tmpDir, 'pre-env.json');
    const postOutFile = path.join(tmpDir, 'post-env.json');

    const dumpEnvCmd = (targetFile: string) =>
      `node -e 'const fs=require("fs"); const out={}; for (const k of Object.keys(process.env)) if (k.startsWith("K6CTL_")) out[k]=process.env[k]; fs.writeFileSync(process.argv[1], JSON.stringify(out));' ${JSON.stringify(targetFile)}`;

    await executeHooks(
      [{ name: 'inspect-pre', command: dumpEnvCmd(preOutFile), timeout: 10 }],
      {
        scriptPath: '/repo/checkout.js',
        namespace: 'perf-preprod',
        parallelism: 6,
        profile: 'preprod',
        phase: 'preRun',
      },
      { defaultWorkingDir: tmpDir, stream: capPre.stream, env: { PATH: process.env.PATH } },
    );

    const preEnv = JSON.parse(await fs.readFile(preOutFile, 'utf8'));
    expect(preEnv).toEqual({
      K6CTL_SCRIPT_PATH: '/repo/checkout.js',
      K6CTL_NAMESPACE: 'perf-preprod',
      K6CTL_PARALLELISM: '6',
      K6CTL_PROFILE: 'preprod',
      K6CTL_HOOK_PHASE: 'preRun',
    });

    await executeHooks(
      [{ name: 'inspect-post', command: dumpEnvCmd(postOutFile), timeout: '10s' }],
      {
        scriptPath: '/repo/checkout.js',
        namespace: 'perf-preprod',
        parallelism: 6,
        profile: 'preprod',
        phase: 'postRun',
        runName: 'checkout-a1b2',
        result: 'failed',
        exitCode: 99,
        durationSeconds: 325,
        summaryFile: '/tmp/summary-a1b2.json',
      },
      { defaultWorkingDir: tmpDir, stream: capPre.stream, env: { PATH: process.env.PATH } },
    );

    const postEnv = JSON.parse(await fs.readFile(postOutFile, 'utf8'));
    expect(postEnv).toEqual({
      K6CTL_SCRIPT_PATH: '/repo/checkout.js',
      K6CTL_NAMESPACE: 'perf-preprod',
      K6CTL_PARALLELISM: '6',
      K6CTL_PROFILE: 'preprod',
      K6CTL_HOOK_PHASE: 'postRun',
      K6CTL_RUN_NAME: 'checkout-a1b2',
      K6CTL_RESULT: 'failed',
      K6CTL_EXIT_CODE: '99',
      K6CTL_DURATION: '325',
      K6CTL_SUMMARY_FILE: '/tmp/summary-a1b2.json',
    });
  });

  test('resolves relative and absolute workingDir against defaultWorkingDir', async () => {
    const subDir = path.join(tmpDir, 'scripts');
    await fs.mkdir(subDir, { recursive: true });
    const cap = captureStream();

    await executeHooks(
      [
        {
          name: 'rel-cwd',
          command: `node -e "console.log(process.cwd())"`,
          workingDir: './scripts',
        },
        {
          name: 'abs-cwd',
          command: `node -e "console.log(process.cwd())"`,
          workingDir: tmpDir,
        },
      ],
      {
        scriptPath: 'test.js',
        namespace: 'default',
        parallelism: 1,
        profile: '',
        phase: 'preRun',
      },
      { defaultWorkingDir: tmpDir, stream: cap.stream },
    );

    const realSubDir = await fs.realpath(subDir);
    const realTmpDir = await fs.realpath(tmpDir);
    const output = cap.getText();
    expect(output).toContain(`[hook:rel-cwd] ${realSubDir}`);
    expect(output).toContain(`[hook:abs-cwd] ${realTmpDir}`);
  });

  test('enforces real timeout with SIGTERM -> SIGKILL and throws K6ctlError(ExitCode.ERROR)', async () => {
    const cap = captureStream();

    // Process ignores SIGTERM to verify SIGKILL escalation works cleanly
    const ignoreTermCmd = `node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"`;

    let caught: unknown;
    try {
      await executeHooks(
        [
          {
            name: 'slow-hook',
            command: ignoreTermCmd,
            timeout: '150ms',
          },
        ],
        {
          scriptPath: 'test.js',
          namespace: 'perf',
          parallelism: 1,
          profile: 'default',
          phase: 'preRun',
        },
        { defaultWorkingDir: tmpDir, stream: cap.stream, killGraceMs: 120 },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(K6ctlError);
    const kErr = caught as K6ctlError;
    expect(kErr.exitCode).toBe(ExitCode.ERROR);
    expect(kErr.message).toContain('slow-hook');
    expect(kErr.message).toMatch(/timed out/i);
    expect(kErr.details?.timedOut).toBe(true);
  });

  test('throws K6ctlError with hook name and exit code when continueOnError is false', async () => {
    const cap = captureStream();

    let caught: unknown;
    try {
      await executeHooks(
        [
          {
            name: 'failing-step',
            command: `node -e "process.exit(7)"`,
          },
          {
            name: 'never-runs',
            command: `node -e "console.log('should-not-run')"`,
          },
        ],
        {
          scriptPath: 'test.js',
          namespace: 'perf',
          parallelism: 1,
          profile: '',
          phase: 'preRun',
        },
        { defaultWorkingDir: tmpDir, stream: cap.stream },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(K6ctlError);
    const kErr = caught as K6ctlError;
    expect(kErr.exitCode).toBe(ExitCode.ERROR);
    expect(kErr.message).toContain('failing-step');
    expect(kErr.message).toContain('7');
    expect(cap.getText()).not.toContain('should-not-run');
  });

  test('warns and continues when continueOnError is true (including on timeout)', async () => {
    const cap = captureStream();
    const logCap = captureStream();
    configureLogger({ stream: logCap.stream, level: 'warn', noColor: true });

    const results = await executeHooks(
      [
        {
          name: 'soft-fail',
          command: `node -e "process.exit(2)"`,
          continueOnError: true,
        },
        {
          name: 'soft-timeout',
          command: `node -e "setTimeout(() => {}, 5000)"`,
          timeout: 0.15,
          continueOnError: true,
        },
        {
          name: 'after-soft',
          command: `node -e "console.log('kept-going')"`,
        },
      ],
      {
        scriptPath: 'test.js',
        namespace: 'perf',
        parallelism: 1,
        profile: '',
        phase: 'postRun',
        runName: 'run-1',
        result: 'passed',
        exitCode: 0,
        durationSeconds: 10,
      },
      { defaultWorkingDir: tmpDir, stream: cap.stream, killGraceMs: 100 },
    );

    expect(results).toHaveLength(3);
    expect(results[0].success).toBe(false);
    expect(results[0].exitCode).toBe(2);
    expect(results[1].success).toBe(false);
    expect(results[1].timedOut).toBe(true);
    expect(results[2].success).toBe(true);
    expect(cap.getText()).toContain('[hook:after-soft] kept-going');
    expect(logCap.getText()).toContain('soft-fail');
    expect(logCap.getText()).toContain('soft-timeout');
  });

  test('supports build phase without scriptPath or parallelism in HookExecutionContext', async () => {
    const cap = captureStream();
    const outFile = path.join(tmpDir, 'build-env.json');
    const dumpEnvCmd = `node -e 'const fs=require("fs"); const out={}; for (const k of Object.keys(process.env)) if (k.startsWith("K6CTL_")) out[k]=process.env[k]; fs.writeFileSync(process.argv[1], JSON.stringify(out));' ${JSON.stringify(outFile)}`;

    const results = await executeHooks(
      [{ name: 'script-build', command: dumpEnvCmd, timeout: '10s' }],
      {
        namespace: 'perf',
        profile: 'preprod',
        phase: 'build',
      },
      { defaultWorkingDir: tmpDir, stream: cap.stream, env: { PATH: process.env.PATH } },
    );

    expect(results).toHaveLength(1);
    expect(results[0].phase).toBe('build');
    expect(results[0].success).toBe(true);

    const buildEnv = JSON.parse(await fs.readFile(outFile, 'utf8'));
    expect(buildEnv).toEqual({
      K6CTL_NAMESPACE: 'perf',
      K6CTL_PROFILE: 'preprod',
      K6CTL_HOOK_PHASE: 'build',
    });
  });
});
