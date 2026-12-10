import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const mockExecFile = jest.fn();

jest.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));

import { ScriptError } from '../../../src/core/errors';
import { inspectScript, runK6Archive } from '../../../src/core/script/exec';

function mockExecFailure(stderr: string, message = 'Command failed'): void {
  mockExecFile.mockImplementationOnce((...args: unknown[]) => {
    const cb = args[args.length - 1] as (
      err: Error | null,
      stdout: string,
      stderr: string,
    ) => void;
    cb(new Error(message), '', stderr);
  });
}

describe('script exec TypeScript moduleSpecifier hints', () => {
  let tmpDir: string;
  let tsScript: string;
  let jsScript: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-script-exec-test-'));
    tsScript = path.join(tmpDir, 'checkout.ts');
    jsScript = path.join(tmpDir, 'checkout.js');
    await fs.writeFile(tsScript, 'export default function () {}\n', 'utf8');
    await fs.writeFile(jsScript, 'export default function () {}\n', 'utf8');
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockExecFile.mockReset();
  });

  test('adds TypeScript bundler hint on inspectScript when .ts script fails with couldn\'t be found', async () => {
    mockExecFailure(
      'ERRO[0000] The moduleSpecifier "./helper" couldn\'t be found on local disk.',
    );

    let caught: unknown;
    try {
      await inspectScript(tsScript);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ScriptError);
    const scriptErr = caught as ScriptError;
    expect(scriptErr.hint).toContain('k6 native TypeScript requires explicit file extensions');
    expect(scriptErr.hint).toContain('"script.dir"');
    expect(scriptErr.hint).toContain('"script.buildCommand"');
  });

  test('adds TypeScript bundler hint on inspectScript when .ts script fails with has no scheme', async () => {
    mockExecFailure(
      'ERRO[0000] GoError: The moduleSpecifier "@app/client" has no scheme',
    );

    let caught: unknown;
    try {
      await inspectScript(tsScript);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ScriptError);
    expect((caught as ScriptError).hint).toContain('tsconfig paths or node_modules');
  });

  test('adds TypeScript bundler hint on runK6Archive for .ts script or .ts specifier in stderr', async () => {
    const outTar = path.join(tmpDir, 'out.tar');

    mockExecFailure(
      'ERRO[0000] The moduleSpecifier "./utils" couldn\'t be found on local disk.',
    );
    await expect(runK6Archive(tsScript, outTar)).rejects.toMatchObject({
      hint: expect.stringContaining('script.buildCommand'),
    });

    mockExecFailure(
      'ERRO[0000] The moduleSpecifier "./utils.ts" couldn\'t be found on local disk.',
    );
    await expect(runK6Archive(jsScript, outTar)).rejects.toMatchObject({
      hint: expect.stringContaining('script.buildCommand'),
    });
  });

  test('does not attach TypeScript hint for plain .js module errors without .ts reference', async () => {
    mockExecFailure(
      'ERRO[0000] The moduleSpecifier "./missing.js" couldn\'t be found on local disk.',
    );

    let caught: unknown;
    try {
      await inspectScript(jsScript);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ScriptError);
    expect((caught as ScriptError).hint).toBeUndefined();
  });
});
