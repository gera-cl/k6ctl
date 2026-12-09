import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { ValidationError } from '../../../src/core/errors';
import { buildHistoryKeyId, HistoryStore } from '../../../src/core/smart/history';
import type { HistoryKey } from '../../../src/core/smart/types';

describe('smart HistoryStore', () => {
  let tmpDir: string;
  let store: HistoryStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-history-test-'));
    store = new HistoryStore(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('separates measurements by composite key (codeHash, context, namespace, profileKey)', async () => {
    const stagingKey: HistoryKey = {
      codeHash: 'abc123def456',
      context: 'gke-staging',
      namespace: 'perf',
      profileKey: 'staging',
    };
    const preprodKey: HistoryKey = {
      codeHash: 'abc123def456',
      context: 'gke-preprod',
      namespace: 'perf',
      profileKey: 'preprod',
    };

    expect(buildHistoryKeyId(stagingKey)).not.toBe(buildHistoryKeyId(preprodKey));

    await store.saveCalibration(stagingKey, {
      durationSec: 60,
      recordedAt: '2026-12-08T10:00:00.000Z',
      scenarios: {
        browse: { avgSec: 1.0, p50Sec: 0.9, p95Sec: 1.5, samples: 100 },
      },
    });
    await store.saveCalibration(preprodKey, {
      durationSec: 60,
      recordedAt: '2026-12-08T10:00:00.000Z',
      scenarios: {
        browse: { avgSec: 2.5, p50Sec: 2.3, p95Sec: 3.8, samples: 100 },
      },
    });

    const now = new Date('2026-12-09T10:00:00.000Z');
    const bestStaging = await store.getBestMeasurement(stagingKey, 14, now);
    const bestPreprod = await store.getBestMeasurement(preprodKey, 14, now);

    expect(bestStaging?.measurements.browse.avgSec).toBe(1.0);
    expect(bestPreprod?.measurements.browse.avgSec).toBe(2.5);
    expect((await store.list()).length).toBe(2);
  });

  test('prioritizes recent calibration over learned runs, falls back when calibration expires, and ignores failed infra/OOM runs', async () => {
    const key: HistoryKey = {
      codeHash: 'deadbeef1234',
      context: 'ctx',
      namespace: 'perf',
      profileKey: 'default',
    };

    await store.saveCalibration(key, {
      durationSec: 60,
      recordedAt: '2026-11-20T00:00:00.000Z', // 19 days old at Dec 9
      scenarios: {
        api: { avgSec: 1.2, p50Sec: 1.1, p95Sec: 1.8, samples: 80 },
      },
      podMetrics: { memoryBytesPerVU: 3_500_000, cpuCoresPerIterPerSec: 0.005 },
    });

    await store.saveRunRecord(key, {
      runName: 'run-ok',
      recordedAt: '2026-12-05T00:00:00.000Z', // 4 days old at Dec 9
      parallelism: 4,
      exitCode: 0,
      scenarios: {
        api: { avgSec: 1.6, p50Sec: 1.5, p95Sec: 2.4, samples: 5000 },
      },
    });

    // OOM run should NOT be selected for learning even though newer
    await store.saveRunRecord(key, {
      runName: 'run-oom',
      recordedAt: '2026-12-08T00:00:00.000Z',
      parallelism: 4,
      exitCode: 137,
      scenarios: {
        api: { avgSec: 9.9, p50Sec: 9.9, p95Sec: 15.0, samples: 50 },
      },
    });

    // On Nov 25, calibration is 5 days old -> calibrated wins
    const whileCalibFresh = await store.getBestMeasurement(key, 14, new Date('2026-11-25T00:00:00.000Z'));
    expect(whileCalibFresh?.source).toBe('calibrated');
    expect(whileCalibFresh?.measurements.api.avgSec).toBe(1.2);
    expect(whileCalibFresh?.podMetrics?.memoryBytesPerVU).toBe(3_500_000);

    // On Dec 9, calibration is 19 days old (> 14) -> falls back to valid learned run (skipping OOM run)
    const afterCalibExpired = await store.getBestMeasurement(key, 14, new Date('2026-12-09T00:00:00.000Z'));
    expect(afterCalibExpired?.source).toBe('learned');
    expect(afterCalibExpired?.measurements.api.avgSec).toBe(1.6);

    // Far in the future -> both expired -> null
    const allExpired = await store.getBestMeasurement(key, 14, new Date('2027-02-01T00:00:00.000Z'));
    expect(allExpired).toBeNull();
  });

  test('supports get, remove, exportJson, and importJson (import, merge, skip, invalid)', async () => {
    const key: HistoryKey = {
      codeHash: 'cafebabe0001',
      context: 'prod-sim',
      namespace: 'perf',
      profileKey: 'load',
    };

    const saved = await store.saveCalibration(key, {
      scriptName: 'checkout.js',
      durationSec: 60,
      recordedAt: '2026-12-08T12:00:00.000Z',
      scenarios: { checkout: { avgSec: 2.0, p50Sec: 1.9, p95Sec: 3.0, samples: 120 } },
    });

    // Lookup by exact ID and prefix
    expect((await store.get(saved.id))?.scriptName).toBe('checkout.js');
    expect((await store.get(saved.id.slice(0, 8)))?.id).toBe(saved.id);

    const exported = await store.exportJson();

    // Import into a fresh store
    const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-history-import-'));
    try {
      const store2 = new HistoryStore(dir2);
      const res1 = await store2.importJson(exported);
      expect(res1).toEqual({ imported: 1, merged: 0, skipped: 0 });

      // Importing identical bundle again skips
      const res2 = await store2.importJson(exported);
      expect(res2).toEqual({ imported: 0, merged: 0, skipped: 1 });

      // Adding a new run to original and re-importing merges
      await store.saveRunRecord(key, {
        runName: 'checkout-r1',
        recordedAt: '2026-12-09T12:00:00.000Z',
        parallelism: 2,
        exitCode: 0,
        scenarios: { checkout: { avgSec: 2.2, p50Sec: 2.1, p95Sec: 3.3, samples: 1000 } },
      });
      const exportedUpdated = await store.exportJson();
      const res3 = await store2.importJson(exportedUpdated);
      expect(res3).toEqual({ imported: 0, merged: 1, skipped: 0 });
      expect((await store2.get(key))?.runs).toHaveLength(1);

      // Invalid JSON throws ValidationError
      await expect(store2.importJson('not-json')).rejects.toThrow(ValidationError);
      await expect(store2.importJson('{"version":2}')).rejects.toThrow(ValidationError);
    } finally {
      await fs.rm(dir2, { recursive: true, force: true });
    }

    // Remove works cleanly
    expect(await store.remove(key)).toBe(true);
    expect(await store.remove(key)).toBe(false);
    expect(await store.get(key)).toBeNull();
  });
});
