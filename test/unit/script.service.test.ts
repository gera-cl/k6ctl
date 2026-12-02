import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { ScriptService } from '../../src/services/script.service';
import { existsSync, statSync } from 'fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as tar from 'tar';
import type { ArchiveResult, ExecFn, K6ScenarioMetrics } from '../../src/types/script.types';

jest.mock('fs', () => {
  const actualFs = jest.requireActual<typeof import('fs')>('fs');
  return {
    ...actualFs,
    existsSync: jest.fn(),
    statSync: jest.fn(),
  };
});

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockedExistsSync = existsSync as unknown as jest.Mock;
const mockedStatSync = statSync as unknown as jest.Mock;

describe('ScriptService', () => {
  let mockExec: jest.MockedFunction<ExecFn>;
  let service: ScriptService;

  beforeEach(() => {
    jest.resetAllMocks();
    mockExec = jest.fn<ExecFn>();
    service = new ScriptService(mockExec);
    mockedStatSync.mockReturnValue({ size: 1024 });
  });

  describe('archiveTest', () => {
    test('throws error if script does not exist', async () => {
      mockedExistsSync.mockReturnValue(false);

      await expect(service.archiveTest('/path/to/script.js'))
        .rejects.toThrow('Script file not found at path: /path/to/script.js');
    });

    test('throws error if output directory does not exist', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)   // script exists
        .mockReturnValueOnce(false); // output dir missing

      await expect(service.archiveTest('/path/to/script.js', '/fake/output'))
        .rejects.toThrow('Output directory does not exist at path: /fake/output');
    });

    test('throws error if k6 is not installed', async () => {
      mockedExistsSync.mockReturnValue(true);
      mockExec.mockRejectedValue(new Error('command not found: k6'));

      await expect(service.archiveTest('/path/to/script.js'))
        .rejects.toThrow('k6 is not installed. Please install k6 to archive scripts.');
    });

    test('throws error if archive file was not created', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)   // script exists
        .mockReturnValueOnce(false); // archive file not created after command
      mockExec.mockResolvedValue({ stdout: '', stderr: 'k6 internal error' });

      await expect(service.archiveTest('/path/to/script.js'))
        .rejects.toThrow('Failed to archive the script:');
    });

    test('returns correct ArchiveResult without output directory', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)  // script exists
        .mockReturnValueOnce(true); // archive file created
      mockExec.mockResolvedValue({ stdout: '', stderr: '' });

      const result = await service.archiveTest('/path/to/script.js');

      expect(result.scriptPath).toBe('/path/to/script.js');
      expect(result.scriptFilename).toBe('script.js');
      expect(result.archiveFilename).toMatch(/^archive-script-\d+\.tar$/);
      expect(result.archivePath).toMatch(/^archive-script-\d+\.tar$/);
    });

    test('returns ArchiveResult with the specified output directory', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)  // script exists
        .mockReturnValueOnce(true)  // output dir exists
        .mockReturnValueOnce(true); // archive file created
      mockExec.mockResolvedValue({ stdout: '', stderr: '' });

      const result = await service.archiveTest('/path/to/script.js', '/output/dir');

      expect(result.archivePath).toMatch(/^\/output\/dir[/\\]archive-script-\d+\.tar$/);
    });

    test('calls k6 version and then the archive command', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      mockExec.mockResolvedValue({ stdout: '', stderr: '' });

      await service.archiveTest('/path/to/script.js');

      expect(mockExec).toHaveBeenCalledTimes(2);
      expect(mockExec).toHaveBeenNthCalledWith(1, 'k6 version');
      expect((mockExec.mock.calls[1][0] as string)).toMatch(/^k6 archive -v -O .+ \/path\/to\/script\.js$/);
    });

    test('sanitizes underscores in script name', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      mockExec.mockResolvedValue({ stdout: '', stderr: '' });

      const result = await service.archiveTest('/path/to/my_script_v2.js');

      expect(result.archiveFilename).toMatch(/^archive-my-script-v2-\d+\.tar$/);
    });

    test('archiveTest without envVars does not include -e flags', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      mockExec.mockResolvedValue({ stdout: '', stderr: '' });

      await service.archiveTest('/path/to/script.js');

      const archiveCommand = (mockExec.mock.calls[1][0] as string);
      expect(archiveCommand).not.toContain(' -e ');
      expect(archiveCommand).toMatch(/^k6 archive -v -O .+ \/path\/to\/script\.js$/);
    });

    test('archiveTest with envVars includes -e flags', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      mockExec.mockResolvedValue({ stdout: '', stderr: '' });

      const envVars = { FOO: 'bar', BAZ: 'qux' };
      await service.archiveTest('/path/to/script.js', undefined, envVars);

      const archiveCommand = (mockExec.mock.calls[1][0] as string);
      expect(archiveCommand).toContain("-e FOO='bar'");
      expect(archiveCommand).toContain("-e BAZ='qux'");
      expect(archiveCommand).toMatch(/^k6 archive -v -O .+ -e .+ \/path\/to\/script\.js$/);
    });

    test('archiveTest escapes single quotes in envVar values', async () => {
      mockedExistsSync
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      mockExec.mockResolvedValue({ stdout: '', stderr: '' });

      const envVars = { KEY: "value'with'quotes" };
      await service.archiveTest('/path/to/script.js', undefined, envVars);

      const archiveCommand = (mockExec.mock.calls[1][0] as string);
      // Single quotes should be escaped as '\''
      expect(archiveCommand).toContain("-e KEY='value'\\''with'\\''quotes'");
    });
  });

  describe('inspectScript', () => {
    test('inspectScript without envVars does not include -e flags', async () => {
      mockExec.mockResolvedValue({ stdout: '{"scenarios": {}}', stderr: '' });

      await service.inspectScript('/path/to/script.js');

      const inspectCommand = (mockExec.mock.calls[0][0] as string);
      expect(inspectCommand).not.toContain(' -e ');
      expect(inspectCommand).toMatch(/^k6 inspect \/path\/to\/script\.js$/);
    });

    test('inspectScript with envVars includes -e flags', async () => {
      mockExec.mockResolvedValue({ stdout: '{"scenarios": {}}', stderr: '' });

      const envVars = { FOO: 'bar', BAZ: 'qux' };
      await service.inspectScript('/path/to/script.js', envVars);

      const inspectCommand = (mockExec.mock.calls[0][0] as string);
      expect(inspectCommand).toContain("-e FOO='bar'");
      expect(inspectCommand).toContain("-e BAZ='qux'");
      expect(inspectCommand).toMatch(/^k6 inspect -e .+ \/path\/to\/script\.js$/);
    });

    test('inspectScript escapes single quotes in envVar values', async () => {
      mockExec.mockResolvedValue({ stdout: '{"scenarios": {}}', stderr: '' });

      const envVars = { KEY: "value'with'quotes" };
      await service.inspectScript('/path/to/script.js', envVars);

      const inspectCommand = (mockExec.mock.calls[0][0] as string);
      expect(inspectCommand).toContain("-e KEY='value'\\''with'\\''quotes'");
    });

    test('throws error if stderr contains ERR', async () => {
      mockExec.mockResolvedValue({ stdout: '', stderr: 'ERR: script compilation failed' });

      await expect(service.inspectScript('/path/to/script.js'))
        .rejects.toThrow('Failed to inspect the script');
    });

    test('returns parsed K6InspectResult on success', async () => {
      const mockResult = { scenarios: { default: { executor: 'ramping-vus' } } };
      mockExec.mockResolvedValue({ stdout: JSON.stringify(mockResult), stderr: '' });

      const result = await service.inspectScript('/path/to/script.js');

      expect(result).toEqual(mockResult);
    });
  });

  describe('extractModifyAndRecompress', () => {
    const actualFs = jest.requireActual<typeof import('fs')>('fs');
    let workDir: string;

    beforeEach(() => {
      mockedExistsSync.mockImplementation((p) => actualFs.existsSync(p as string));
      mockedStatSync.mockImplementation((p) => actualFs.statSync(p as string));
      workDir = actualFs.mkdtempSync(join(tmpdir(), 'k6ctl-test-'));
    });

    afterEach(() => {
      actualFs.rmSync(workDir, { recursive: true, force: true });
    });

    async function createArchive(scenarios: Record<string, unknown>): Promise<ArchiveResult> {
      const srcDir = join(workDir, 'src');
      actualFs.mkdirSync(join(srcDir, 'data'), { recursive: true });
      actualFs.mkdirSync(join(srcDir, 'file'), { recursive: true });
      actualFs.writeFileSync(join(srcDir, 'metadata.json'), JSON.stringify({ options: { scenarios } }));
      const archivePath = join(workDir, 'archive-script-1.tar');
      await tar.c({ file: archivePath, cwd: srcDir }, ['metadata.json', 'data', 'file']);
      return {
        archivePath,
        archiveFilename: 'archive-script-1.tar',
        archiveSize: actualFs.statSync(archivePath).size,
        scriptPath: '/path/to/script.js',
        scriptFilename: 'script.js',
      };
    }

    async function readMetadata(archivePath: string): Promise<any> {
      const outDir = join(workDir, 'out');
      actualFs.mkdirSync(outDir, { recursive: true });
      await tar.x({ file: archivePath, cwd: outDir });
      return JSON.parse(actualFs.readFileSync(join(outDir, 'metadata.json'), 'utf8'));
    }

    function metric(name: string, recommendedMaxVUs: number): K6ScenarioMetrics {
      return { name, peakTps: 0, totalIterations: 0, requiredMaxVUs: 0, recommendedMaxVUs, stageMetrics: [] };
    }

    test('ignores null metrics and updates scenarios with metrics', async () => {
      const archive = await createArchive({
        create_promise: { executor: 'constant-arrival-rate', preAllocatedVUs: 1, maxVUs: 2 },
        create_reservation_1: { executor: 'ramping-arrival-rate', preAllocatedVUs: 20, maxVUs: 5000 },
        vus: { executor: 'constant-vus', vus: 10 },
      });

      const result = await service.extractModifyAndRecompress(archive, [
        null,
        metric('create_promise', 0.12),
        metric('create_reservation_1', 720),
      ]);

      const { scenarios } = (await readMetadata(result.archivePath)).options;
      expect(scenarios.create_promise).toMatchObject({ maxVUs: 1, preAllocatedVUs: 1 });
      expect(scenarios.create_reservation_1).toMatchObject({ maxVUs: 720, preAllocatedVUs: 504 });
      expect(scenarios.vus).toEqual({ executor: 'constant-vus', vus: 10 });
    });
  });
});
