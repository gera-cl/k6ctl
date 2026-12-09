import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { ScriptError } from '../../../src/core/errors';
import { getK6Version, inspectScript, runK6Archive } from '../../../src/core/script/exec';
import {
  analyzeScriptSource,
  canonicalizeJson,
  computeDeterministicArchiveHashes,
} from '../../../src/core/script/hash';
import { generateWrapperSource } from '../../../src/core/script/wrapper';

describe('script exec, hash, and wrapper (unit)', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-v2-script-unit-'));
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  test('exec helpers throw ScriptError with actionable hint on ENOENT', async () => {
    const missingBin = 'nonexistent-k6-binary-xyz';
    await expect(getK6Version(missingBin)).rejects.toThrow(ScriptError);
    await expect(inspectScript('/tmp/fake.js', { binary: missingBin })).rejects.toThrow(ScriptError);
    await expect(runK6Archive('/tmp/fake.js', '/tmp/fake.tar', { binary: missingBin })).rejects.toThrow(
      ScriptError,
    );
  });

  test('analyzeScriptSource detects exports, lifecycle hooks, and open() without SharedArray', () => {
    const withRawOpen = `
      // export function setup() {}
      const raw = open('./data.csv');
      export default function () { console.log(raw); }
    `;
    const sig1 = analyzeScriptSource(withRawOpen);
    expect(sig1.hasDefaultExport).toBe(true);
    expect(sig1.hasSetup).toBe(false);
    expect(sig1.hasTeardown).toBe(false);
    expect(sig1.hasHandleSummary).toBe(false);
    expect(sig1.usesOpenWithoutSharedArray).toBe(true);

    const withSharedArray = `
      import { SharedArray } from 'k6/data';
      const data = new SharedArray('d', () => JSON.parse(open('./data.json')));
      export function setup() { return { ok: true }; }
      export const teardown = () => {};
      export function doBrowse() {}
      export { mySummary as handleSummary };
    `;
    const sig2 = analyzeScriptSource(withSharedArray);
    expect(sig2.hasDefaultExport).toBe(false);
    expect(sig2.hasSetup).toBe(true);
    expect(sig2.hasTeardown).toBe(true);
    expect(sig2.hasHandleSummary).toBe(true);
    expect(sig2.exportedFunctions).toEqual(
      expect.arrayContaining(['doBrowse', 'setup', 'teardown', 'handleSummary']),
    );
    expect(sig2.usesOpenWithoutSharedArray).toBe(false);
  });

  test('canonicalizeJson sorts nested keys deterministically', () => {
    const a = canonicalizeJson({ b: 1, a: { z: true, m: [3, { y: 1, x: 2 }] } });
    const b = canonicalizeJson({ a: { m: [3, { x: 2, y: 1 }], z: true }, b: 1 });
    expect(a).toBe(b);
  });

  test('generateWrapperSource re-exports only existing symbols and handles summaryMode/calibration', () => {
    const noDefault = generateWrapperSource({
      importPath: './multi.js',
      scenarioNames: ['browse', 'checkout'],
      execFunctions: ['doBrowse', 'doCheckout', 'default', 'setup'],
      hasDefault: false,
      hasSetup: false,
      hasTeardown: false,
      hasHandleSummary: false,
      summaryMode: 'disabled',
    });
    expect(noDefault).not.toContain('export default');
    expect(noDefault).not.toContain('export const setup');
    expect(noDefault).toContain('export const doBrowse = __user.doBrowse;');
    expect(noDefault).toContain('export const doCheckout = __user.doCheckout;');
    expect(noDefault).toContain('K6CTL_SUMMARY ');
    expect(noDefault).toContain('p(99)');
    expect(noDefault).toContain('const __k6ctlScenarios = ["browse","checkout"];');
    expect(noDefault).toContain("'iteration_duration{scenario:' + scn + '}'");

    const calibrate = generateWrapperSource({
      importPath: './user.js',
      scenarioNames: ['api'],
      execFunctions: [],
      hasDefault: true,
      hasSetup: true,
      hasTeardown: true,
      hasHandleSummary: true,
      summaryMode: 'disabled',
      calibrateScenarios: {
        api: {
          executor: 'constant-arrival-rate',
          rate: 5,
          timeUnit: '1s',
          duration: '60s',
          preAllocatedVUs: 2,
          maxVUs: 10,
        },
      },
    });
    expect(calibrate).toContain('export default __user.default;');
    expect(calibrate).toContain('export const setup = __user.setup;');
    expect(calibrate).toContain('export const teardown = __user.teardown;');
    expect(calibrate).toContain('__user.handleSummary');
    expect(calibrate).toContain('"duration":"60s"');
  });

  test('computeDeterministicArchiveHashes includes https/ imports and ignores timestamps', async () => {
    const dir1 = path.join(tmpRoot, 'https-sim-1');
    const dir2 = path.join(tmpRoot, 'https-sim-2');
    for (const d of [dir1, dir2]) {
      await fs.mkdir(path.join(d, 'https', 'jslib.k6.io', 'lib'), { recursive: true });
      await fs.mkdir(path.join(d, 'file', 'work', d === dir1 ? 'a' : 'b'), { recursive: true });
      const pwd = `file:///work/${d === dir1 ? 'a' : 'b'}`;
      await fs.writeFile(
        path.join(d, 'metadata.json'),
        JSON.stringify({
          pwd,
          filename: `${pwd}/main.js`,
          options: d === dir1 ? { vus: 5, duration: '10s' } : { duration: '10s', vus: 5 },
        }),
        'utf8',
      );
      await fs.writeFile(path.join(d, 'data'), 'export default function() {}', 'utf8');
      await fs.writeFile(
        path.join(d, 'https', 'jslib.k6.io', 'lib', 'index.js'),
        'export const x = 1;',
        'utf8',
      );
    }

    const h1 = await computeDeterministicArchiveHashes(dir1);
    const h2 = await computeDeterministicArchiveHashes(dir2);
    expect(h1.codeHash).toBe(h2.codeHash);
    expect(h1.optionsHash).toBe(h2.optionsHash);

    await fs.writeFile(
      path.join(dir2, 'https', 'jslib.k6.io', 'lib', 'index.js'),
      'export const x = 2;',
      'utf8',
    );
    const h3 = await computeDeterministicArchiveHashes(dir2);
    expect(h3.codeHash).not.toBe(h1.codeHash);
  });
});
