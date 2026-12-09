import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import * as tar from 'tar';
import { ScriptError } from '../../../src/core/errors';
import { buildScriptArchive } from '../../../src/core/script/archive';
import { getK6Version, inspectScript } from '../../../src/core/script/exec';
import {
  analyzeScriptSource,
  canonicalizeJson,
  computeDeterministicArchiveHashes,
} from '../../../src/core/script/hash';
import { parseRunnerSummaryFromLogs } from '../../../src/core/script/summaryParser';
import { generateWrapperSource } from '../../../src/core/script/wrapper';

const execFileAsync = promisify(execFile);

async function runK6ArchiveLocally(archivePath: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('k6', ['run', '--quiet', archivePath], {
      encoding: 'utf8',
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

describe('script exec, hash, wrapper, and archive', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-v2-script-test-'));
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  test('getK6Version parses local k6 semver and throws ScriptError on ENOENT', async () => {
    const version = await getK6Version('k6');
    expect(version).toMatch(/^\d+\.\d+\.\d+/);

    await expect(getK6Version('nonexistent-k6-binary-xyz')).rejects.toThrow(ScriptError);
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
    expect(sig2.exportedFunctions).toEqual(expect.arrayContaining(['doBrowse', 'setup', 'teardown', 'handleSummary']));
    expect(sig2.usesOpenWithoutSharedArray).toBe(false);
  });

  test('canonicalizeJson sorts nested keys deterministically', () => {
    const a = canonicalizeJson({ b: 1, a: { z: true, m: [3, { y: 1, x: 2 }] } });
    const b = canonicalizeJson({ a: { m: [3, { x: 2, y: 1 }], z: true }, b: 1 });
    expect(a).toBe(b);
  });

  test('generateWrapperSource re-exports only existing symbols', () => {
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
  });

  test('real k6 run: script with export default + open() + setup/teardown + summaryMode=full', async () => {
    const dir = path.join(tmpRoot, 'default-script');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'payload.txt'), 'sample-data\n', 'utf8');
    const scriptPath = path.join(dir, 'basic.js');
    await fs.writeFile(
      scriptPath,
      `
import { sleep } from 'k6';
const txt = open('./payload.txt');
export const options = {
  scenarios: {
    browse: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: '1s',
      preAllocatedVUs: 2,
      maxVUs: 5,
    },
  },
};
export function setup() { return { len: txt.length }; }
export default function (data) {
  if (!data || data.len <= 0) throw new Error('missing setup data');
  sleep(0.02);
}
export function teardown() {}
`,
      'utf8',
    );

    const inspect = await inspectScript(scriptPath);
    expect(inspect.scenarios?.browse?.executor).toBe('constant-arrival-rate');

    const archive = await buildScriptArchive(scriptPath, {
      outputDir: tmpRoot,
      wrapSummary: true,
      summaryMode: 'full',
      inspectResult: inspect,
    });

    expect(existsSync(archive.archivePath)).toBe(true);
    expect(archive.hasSetup).toBe(true);
    expect(archive.hasTeardown).toBe(true);
    expect(archive.usesOpenWithoutSharedArray).toBe(true);
    expect(archive.codeHash).toHaveLength(12);
    expect(archive.optionsHash).toHaveLength(12);

    // Ensure temp wrapper file was cleaned up from script directory
    const dirEntries = await fs.readdir(dir);
    expect(dirEntries.some((f) => f.startsWith('.k6ctl-wrap-'))).toBe(false);

    const run = await runK6ArchiveLocally(archive.archivePath);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('iteration_duration:');

    const summary = parseRunnerSummaryFromLogs(run.stdout);
    expect(summary).not.toBeNull();
    expect(summary!.v).toBe(1);
    expect(summary!.scenarios.browse).toBeDefined();
    expect(summary!.scenarios.browse.iterations).toBeGreaterThanOrEqual(1);
    expect(summary!.scenarios.browse.iter).not.toBeNull();
    expect(summary!.scenarios.browse.iter!.avg).toBeGreaterThan(0);

    // Guarantee K6CTL_SUMMARY line is strictly < 4 KB
    const summaryLine = run.stdout.split('\n').find((l) => l.includes('K6CTL_SUMMARY '))!;
    expect(Buffer.byteLength(summaryLine, 'utf8')).toBeLessThan(4096);
  }, 30000);

  test('real k6 run: multi-exec script WITHOUT export default + summaryMode=disabled', async () => {
    const dir = path.join(tmpRoot, 'multi-exec');
    await fs.mkdir(dir, { recursive: true });
    const scriptPath = path.join(dir, 'multi.js');
    await fs.writeFile(
      scriptPath,
      `
import { sleep } from 'k6';
export const options = {
  scenarios: {
    browse: {
      executor: 'constant-arrival-rate',
      rate: 4,
      timeUnit: '1s',
      duration: '1s',
      preAllocatedVUs: 2,
      maxVUs: 4,
      exec: 'runBrowse',
    },
    checkout: {
      executor: 'constant-arrival-rate',
      rate: 2,
      timeUnit: '1s',
      duration: '1s',
      preAllocatedVUs: 1,
      maxVUs: 3,
      exec: 'runCheckout',
    },
  },
};
export function runBrowse() { sleep(0.02); }
export function runCheckout() { sleep(0.03); }
`,
      'utf8',
    );

    const archive = await buildScriptArchive(scriptPath, {
      outputDir: tmpRoot,
      wrapSummary: true,
      summaryMode: 'disabled',
    });

    const run = await runK6ArchiveLocally(archive.archivePath);
    expect(run.exitCode).toBe(0);

    // summaryMode=disabled should emit ONLY the K6CTL_SUMMARY line (no text summary)
    const nonEmptyLines = run.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    expect(nonEmptyLines).toHaveLength(1);
    expect(nonEmptyLines[0].startsWith('K6CTL_SUMMARY ')).toBe(true);

    const summary = parseRunnerSummaryFromLogs(run.stdout);
    expect(summary).not.toBeNull();
    expect(summary!.scenarios.browse.iterations).toBeGreaterThanOrEqual(1);
    expect(summary!.scenarios.checkout.iterations).toBeGreaterThanOrEqual(1);
  }, 30000);

  test('real k6 run: user handleSummary receives cleaned data without synthetic submetrics', async () => {
    const dir = path.join(tmpRoot, 'user-summary');
    await fs.mkdir(dir, { recursive: true });
    const scriptPath = path.join(dir, 'custom_summary.js');
    await fs.writeFile(
      scriptPath,
      `
import { sleep } from 'k6';
export const options = {
  scenarios: {
    api: {
      executor: 'constant-arrival-rate',
      rate: 4,
      timeUnit: '1s',
      duration: '1s',
      preAllocatedVUs: 2,
      maxVUs: 4,
    },
  },
};
export default function () { sleep(0.01); }
export function handleSummary(data) {
  const keys = Object.keys(data.metrics || {});
  return {
    stdout: 'USER_METRIC_KEYS=' + JSON.stringify(keys) + '\\n',
  };
}
`,
      'utf8',
    );

    const archive = await buildScriptArchive(scriptPath, {
      outputDir: tmpRoot,
      wrapSummary: true,
      summaryMode: 'full',
    });

    const run = await runK6ArchiveLocally(archive.archivePath);
    expect(run.exitCode).toBe(0);

    const userLine = run.stdout.split('\n').find((l) => l.startsWith('USER_METRIC_KEYS='));
    expect(userLine).toBeDefined();
    const userKeys = JSON.parse(userLine!.slice('USER_METRIC_KEYS='.length)) as string[];
    // Synthetic submetrics must NOT leak into user handleSummary
    expect(userKeys).not.toContain('iteration_duration{scenario:api}');
    expect(userKeys).not.toContain('iterations{scenario:api}');
    expect(userKeys).not.toContain('dropped_iterations{scenario:api}');

    // K6CTL_SUMMARY must still be appended cleanly
    const summary = parseRunnerSummaryFromLogs(run.stdout);
    expect(summary).not.toBeNull();
    expect(summary!.scenarios.api.iterations).toBeGreaterThanOrEqual(1);
  }, 30000);

  test('real k6 run: calibrateScenarios overrides scenarios and discards failing user thresholds', async () => {
    const dir = path.join(tmpRoot, 'calibrate-mode');
    await fs.mkdir(dir, { recursive: true });
    const scriptPath = path.join(dir, 'strict_threshold.js');
    await fs.writeFile(
      scriptPath,
      `
import { sleep } from 'k6';
export const options = {
  scenarios: {
    api: {
      executor: 'constant-arrival-rate',
      rate: 500,
      timeUnit: '1s',
      duration: '10m',
      preAllocatedVUs: 1,
      maxVUs: 10,
    },
  },
  thresholds: {
    // Impossible threshold that would normally exit 99
    iterations: ['count>999999'],
  },
};
export default function () { sleep(0.01); }
`,
      'utf8',
    );

    const archive = await buildScriptArchive(scriptPath, {
      outputDir: tmpRoot,
      wrapSummary: true,
      summaryMode: 'disabled',
      calibrateScenarios: {
        api: {
          executor: 'constant-arrival-rate',
          rate: 5,
          timeUnit: '1s',
          duration: '1s',
          preAllocatedVUs: 2,
          maxVUs: 5,
        },
      },
    });

    const run = await runK6ArchiveLocally(archive.archivePath);
    expect(run.exitCode).toBe(0);

    const summary = parseRunnerSummaryFromLogs(run.stdout);
    expect(summary).not.toBeNull();
    expect(summary!.thresholdsFailed).toBeUndefined();
    expect(summary!.scenarios.api.iterations).toBeGreaterThanOrEqual(1);
  }, 30000);

  test('codeHash is deterministic across raw, wrapped, calibrate, and different local paths', async () => {
    const dirA = path.join(tmpRoot, 'hash-dir-a');
    const dirB = path.join(tmpRoot, 'hash-dir-b with space');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });

    const helperCode = `export function val() { return 42; }\n`;
    const mainCode = `
import { val } from './helper.js';
export const options = {
  scenarios: {
    api: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: '2s',
      preAllocatedVUs: 1,
      maxVUs: 5,
    },
  },
};
export default function () { return val(); }
`;

    await fs.writeFile(path.join(dirA, 'helper.js'), helperCode, 'utf8');
    await fs.writeFile(path.join(dirA, 'my test.js'), mainCode, 'utf8');
    await fs.writeFile(path.join(dirB, 'helper.js'), helperCode, 'utf8');
    await fs.writeFile(path.join(dirB, 'my test.js'), mainCode, 'utf8');

    const rawA = await buildScriptArchive(path.join(dirA, 'my test.js'), {
      outputDir: tmpRoot,
      wrapSummary: false,
    });
    const wrappedA = await buildScriptArchive(path.join(dirA, 'my test.js'), {
      outputDir: tmpRoot,
      wrapSummary: true,
      summaryMode: 'disabled',
    });
    const calibA = await buildScriptArchive(path.join(dirA, 'my test.js'), {
      outputDir: tmpRoot,
      wrapSummary: true,
      summaryMode: 'disabled',
      calibrateScenarios: {
        api: {
          executor: 'constant-arrival-rate',
          rate: 2,
          timeUnit: '1s',
          duration: '1s',
          preAllocatedVUs: 2,
          maxVUs: 4,
        },
      },
    });
    const rawB = await buildScriptArchive(path.join(dirB, 'my test.js'), {
      outputDir: tmpRoot,
      wrapSummary: false,
    });
    const wrappedB = await buildScriptArchive(path.join(dirB, 'my test.js'), {
      outputDir: tmpRoot,
      wrapSummary: true,
    });

    // All 5 archives must share the exact same deterministic codeHash
    expect(wrappedA.codeHash).toBe(rawA.codeHash);
    expect(calibA.codeHash).toBe(rawA.codeHash);
    expect(rawB.codeHash).toBe(rawA.codeHash);
    expect(wrappedB.codeHash).toBe(rawA.codeHash);

    // optionsHash matches between two identical raw archives in different dirs
    expect(rawB.optionsHash).toBe(rawA.optionsHash);

    // Modifying helper changes codeHash
    await fs.writeFile(path.join(dirA, 'helper.js'), `export function val() { return 99; }\n`, 'utf8');
    const changed = await buildScriptArchive(path.join(dirA, 'my test.js'), {
      outputDir: tmpRoot,
      wrapSummary: true,
    });
    expect(changed.codeHash).not.toBe(rawA.codeHash);
  }, 30000);

  test('envAtBuild sanitizes metadata.env and metadataModifier repacks all top-level entries (B14)', async () => {
    const dir = path.join(tmpRoot, 'env-repack');
    await fs.mkdir(dir, { recursive: true });
    const scriptPath = path.join(dir, 'env_script.js');
    await fs.writeFile(
      scriptPath,
      `
export const options = {
  scenarios: {
    api: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.TARGET_RATE || 2),
      timeUnit: '1s',
      duration: '1s',
      preAllocatedVUs: 1,
      maxVUs: 2,
    },
  },
};
export default function () {}
`,
      'utf8',
    );

    const archive = await buildScriptArchive(scriptPath, {
      outputDir: tmpRoot,
      envAtBuild: { TARGET_RATE: '4', BUILD_SECRET: 'do-not-leak' },
      metadataModifier: (meta) => {
        const opts = meta.options as { scenarios: Record<string, Record<string, unknown>> };
        opts.scenarios.api.maxVUs = 8;
        opts.scenarios.api.preAllocatedVUs = 4;
      },
    });

    // Extract repacked archive and verify metadata.env was sanitized and modified scenarios persisted
    const ext = path.join(tmpRoot, 'ext-env-check');
    await fs.mkdir(ext, { recursive: true });
    await tar.x({ file: archive.archivePath, cwd: ext });

    const meta = JSON.parse(await fs.readFile(path.join(ext, 'metadata.json'), 'utf8')) as {
      env: Record<string, string>;
      options: { scenarios: Record<string, Record<string, unknown>> };
    };
    expect(meta.env).toEqual({});
    expect(meta.options.scenarios.api.rate).toBe(4);
    expect(meta.options.scenarios.api.maxVUs).toBe(8);
    expect(meta.options.scenarios.api.preAllocatedVUs).toBe(4);

    // Repacked archive executes cleanly in real k6
    const run = await runK6ArchiveLocally(archive.archivePath);
    expect(run.exitCode).toBe(0);
  }, 30000);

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

    // Changing https/ file must change codeHash
    await fs.writeFile(
      path.join(dir2, 'https', 'jslib.k6.io', 'lib', 'index.js'),
      'export const x = 2;',
      'utf8',
    );
    const h3 = await computeDeterministicArchiveHashes(dir2);
    expect(h3.codeHash).not.toBe(h1.codeHash);
  });

  test('real k6 run: captures failing user thresholds (exit 99) while cleaning synthetic rules on shared keys', async () => {
    const dir = path.join(tmpRoot, 'failing-threshold');
    await fs.mkdir(dir, { recursive: true });
    const scriptPath = path.join(dir, 'fail_th.js');
    await fs.writeFile(
      scriptPath,
      `
import { sleep } from 'k6';
export const options = {
  scenarios: {
    api: {
      executor: 'constant-arrival-rate',
      rate: 3,
      timeUnit: '1s',
      duration: '1s',
      preAllocatedVUs: 2,
      maxVUs: 4,
    },
  },
  thresholds: {
    'iteration_duration{scenario:api}': ['p(95)<5000'],
    'iterations': ['count>99999'],
  },
};
export default function () { sleep(0.01); }
export function handleSummary(data) {
  const apiMetric = data.metrics['iteration_duration{scenario:api}'];
  const thKeys = apiMetric && apiMetric.thresholds ? Object.keys(apiMetric.thresholds) : [];
  return { stdout: 'SHARED_TH_KEYS=' + JSON.stringify(thKeys) + '\\n' };
}
`,
      'utf8',
    );

    const archive = await buildScriptArchive(scriptPath, {
      outputDir: tmpRoot,
      wrapSummary: true,
      summaryMode: 'disabled',
    });

    const run = await runK6ArchiveLocally(archive.archivePath);
    expect(run.exitCode).toBe(99);

    // User's own rule on iteration_duration{scenario:api} is preserved, synthetic max>=0 is stripped
    const sharedLine = run.stdout.split('\n').find((l) => l.startsWith('SHARED_TH_KEYS='));
    expect(sharedLine).toBeDefined();
    expect(JSON.parse(sharedLine!.slice('SHARED_TH_KEYS='.length))).toEqual(['p(95)<5000']);

    const summary = parseRunnerSummaryFromLogs(run.stdout);
    expect(summary).not.toBeNull();
    expect(summary!.thresholdsFailed).toEqual(['iterations: count>99999']);
  }, 30000);
});
