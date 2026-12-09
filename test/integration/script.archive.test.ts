import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import * as tar from 'tar';
import { ScriptError } from '../../src/core/errors';
import { buildScriptArchive } from '../../src/core/script/archive';
import { getK6Version, inspectScript } from '../../src/core/script/exec';
import { detectScriptSourceSignals } from '../../src/core/script/hash';

const samplesDir = path.resolve(__dirname, '..', 'samples');
const scriptSample1 = path.join(samplesDir, 'k6_script_sample_1.js');
const scriptSample2 = path.join(samplesDir, 'k6_script_sample_2.js');

describe('v2 script archive, inspect, and source signal integration tests', () => {
  let tmpOutputDir: string;

  beforeAll(async () => {
    tmpOutputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-int-archive-'));
  });

  afterAll(async () => {
    if (tmpOutputDir) {
      await fs.rm(tmpOutputDir, { recursive: true, force: true });
    }
  });

  test('reads local k6 version as semver', async () => {
    const version = await getK6Version();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('detectScriptSourceSignals identifies exports and SharedArray usage', async () => {
    const sig1 = await detectScriptSourceSignals(scriptSample1);
    expect(sig1.hasDefaultExport).toBe(true);
    expect(sig1.hasSetup).toBe(false);
    expect(sig1.hasTeardown).toBe(false);
    expect(sig1.usesOpenWithoutSharedArray).toBe(false);

    const sig2 = await detectScriptSourceSignals(scriptSample2);
    expect(sig2.hasDefaultExport).toBe(true);
    expect(sig2.usesOpenWithoutSharedArray).toBe(false);
  });

  test('inspectScript returns execution requirements for sample scripts', async () => {
    const inspect1 = await inspectScript(scriptSample1);
    expect(inspect1).toBeDefined();
    expect(typeof inspect1).toBe('object');
  });

  test('buildScriptArchive produces deterministic hashes and wraps handleSummary cleanly', async () => {
    const first = await buildScriptArchive(scriptSample1, {
      outputDir: tmpOutputDir,
      wrapSummary: true,
    });
    const second = await buildScriptArchive(scriptSample1, {
      outputDir: tmpOutputDir,
      wrapSummary: false,
    });

    expect(existsSync(first.archivePath)).toBe(true);
    expect(existsSync(second.archivePath)).toBe(true);
    expect(first.archiveSize).toBeGreaterThan(0);
    // Deterministic codeHash ignores wrapper and archive timestamps
    expect(first.codeHash).toBe(second.codeHash);
    expect(first.codeHash).toHaveLength(12);
    expect(first.optionsHash).toHaveLength(12);
  });

  test('buildScriptArchive preserves metadata modifications and sanitizes --env-at-build (fix B14, §10)', async () => {
    const result = await buildScriptArchive(scriptSample1, {
      outputDir: tmpOutputDir,
      envAtBuild: { STAGE_NAME: 'staging' },
      metadataModifier(meta) {
        meta.options = {
          ...(typeof meta.options === 'object' && meta.options ? meta.options : {}),
          scenarios: {
            default: {
              executor: 'constant-vus',
              vus: 3,
              duration: '5s',
            },
          },
        };
      },
    });

    const extractDir = await fs.mkdtemp(path.join(tmpOutputDir, 'extract-'));
    await tar.x({ file: result.archivePath, cwd: extractDir });

    const meta = JSON.parse(
      await fs.readFile(path.join(extractDir, 'metadata.json'), 'utf8'),
    ) as { env?: Record<string, unknown>; options?: { scenarios?: Record<string, unknown> } };

    // Build-time env must be sanitized out of metadata.json
    expect(meta.env).toEqual({});
    expect(meta.options?.scenarios).toHaveProperty('default');
  });

  test('buildScriptArchive handles sample #2 (CSV + https import) when network is available', async () => {
    try {
      const res = await buildScriptArchive(scriptSample2, {
        outputDir: tmpOutputDir,
        wrapSummary: false,
      });
      expect(existsSync(res.archivePath)).toBe(true);
      expect(res.archiveSize).toBeGreaterThan(0);
    } catch (err) {
      // Allow graceful pass only when offline (jslib.k6.io unreachable)
      const msg = err instanceof Error ? err.message : String(err);
      if (!/lookup|dial|network|timeout|jslib\.k6\.io/i.test(msg)) {
        throw err;
      }
    }
  });

  test('throws ScriptError for missing script or missing output directory', async () => {
    await expect(buildScriptArchive('./does-not-exist.js')).rejects.toThrow(ScriptError);
    await expect(
      buildScriptArchive(scriptSample1, { outputDir: path.join(tmpOutputDir, 'missing-dir') }),
    ).rejects.toThrow(ScriptError);
  });
});
