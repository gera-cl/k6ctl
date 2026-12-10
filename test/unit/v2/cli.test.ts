import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import yaml from 'js-yaml';

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn(),
  CoreV1Api: jest.fn(),
  BatchV1Api: jest.fn(),
  CustomObjectsApi: jest.fn(),
  AuthorizationV1Api: jest.fn(),
  ApiextensionsV1Api: jest.fn(),
  Metrics: jest.fn(),
  Log: jest.fn(),
  Exec: jest.fn(),
  Watch: jest.fn(),
  PatchStrategy: {
    MergePatch: 'application/merge-patch+json',
  },
  setHeaderOptions: jest.fn(),
}));

import { main } from '../../../src/cli';
import {
  ALLOWED_SHORT_FLAGS,
  collectShortFlagUsages,
  createProgram,
} from '../../../src/cli/program';
import { parseRunnerImageTag } from '../../../src/cli/commands/doctor';
import { loadConfig } from '../../../src/core/config/loader';
import {
  ConfigError,
  ExitCode,
  K6ctlError,
  RunExecutionError,
  ValidationError,
} from '../../../src/core/errors';
import type { K8sClient } from '../../../src/core/k8s/client';
import * as scriptArchive from '../../../src/core/script/archive';
import * as scriptExec from '../../../src/core/script/exec';
import type { K6InspectResult } from '../../../src/core/script/types';
import { HistoryStore } from '../../../src/core/smart/history';
import { resetColorEnabled } from '../../../src/ui/colors';
import { clearSecrets, configureLogger, REDACTED_VALUE } from '../../../src/ui/logger';

const sampleScript1 = path.resolve(__dirname, '..', '..', 'samples', 'k6_script_sample_1.js');

function createCaptureStream(): { stream: Writable; read: () => string } {
  let content = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      content += chunk.toString();
      cb();
    },
  });
  return {
    stream,
    read: () => content,
  };
}

async function runCliCommand(
  args: string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    historyStore?: HistoryStore;
    k8sClientFactory?: (context?: string) => K8sClient;
  },
): Promise<{ stdout: string; stderr: string }> {
  const out = createCaptureStream();
  const err = createCaptureStream();
  const program = createProgram({
    cwd: opts.cwd,
    env: opts.env ?? { ...process.env, NO_COLOR: '1' },
    stdout: out.stream,
    stderr: err.stream,
    historyStore: opts.historyStore,
    k8sClientFactory: opts.k8sClientFactory,
    exitOverride: true,
  });

  await program.parseAsync(args, { from: 'user' });
  return { stdout: out.read(), stderr: err.read() };
}

function createMockDoctorK8sClient(allowed: Partial<Record<string, boolean>> = {}): K8sClient {
  const isAllowed = (resource: string, subresource?: string, verb?: string): boolean => {
    const key = subresource ? `${resource}/${subresource}` : resource;
    if (key in allowed) return Boolean(allowed[key]);
    if (verb && `${key}:${verb}` in allowed) return Boolean(allowed[`${key}:${verb}`]);
    return true;
  };

  return {
    getCurrentContext: () => 'test-ctx',
    getClusterServer: () => 'https://127.0.0.1:6443',
    authApi: {
      createSelfSubjectAccessReview: jest.fn(async (req: unknown) => {
        const ra = (
          req as {
            body?: { spec?: { resourceAttributes?: { resource?: string; subresource?: string; verb?: string } } };
          }
        )?.body?.spec?.resourceAttributes;
        return {
          status: {
            allowed: isAllowed(ra?.resource ?? '', ra?.subresource, ra?.verb),
          },
        };
      }),
    },
    apiExtensionsApi: {
      readCustomResourceDefinition: jest.fn(async () => ({
        spec: {
          versions: [
            {
              name: 'v1alpha1',
              served: true,
              schema: {
                openAPIV3Schema: {
                  properties: {
                    spec: {
                      properties: {
                        args: { type: 'array' },
                        initializer: { properties: { disabled: { type: 'boolean' } } },
                      },
                    },
                  },
                },
              },
            },
          ],
        },
      })),
    },
    listTestRuns: jest.fn(async () => []),
    getPodMetrics: jest.fn(async () => []),
  } as unknown as K8sClient;
}

describe('CLI v2 program & commands', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-cli-test-'));
  });

  afterEach(async () => {
    resetColorEnabled();
    clearSecrets();
    configureLogger({ level: 'info', outputFormat: 'table', stream: process.stderr });
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('command registration, aliases, help groups, and §5.2 short-flag uniqueness', () => {
    test('registers all v2 commands, aliases (list -> ls, delete -> rm), and auto subcommands', () => {
      const program = createProgram();
      const byName = new Map(program.commands.map((c) => [c.name(), c]));

      const expectedCommands = [
        'run',
        'render',
        'auto',
        'ls',
        'status',
        'logs',
        'wait',
        'stop',
        'rm',
        'init',
        'doctor',
        'migrate-config',
        'completion',
      ];
      for (const name of expectedCommands) {
        expect(byName.has(name)).toBe(true);
      }

      // Moved under `k6ctl auto` — must not exist at top level
      expect(byName.has('plan')).toBe(false);
      expect(byName.has('calibrate')).toBe(false);
      expect(byName.has('history')).toBe(false);

      expect(byName.get('ls')?.aliases()).toContain('list');
      expect(byName.get('rm')?.aliases()).toContain('delete');

      // Direct run and render have no --smart / --no-smart / --tolerance / --iteration-duration
      for (const directCmdName of ['run', 'render']) {
        const optLongs = new Set(byName.get(directCmdName)?.options.map((o) => o.long));
        expect(optLongs.has('--smart')).toBe(false);
        expect(optLongs.has('--no-smart')).toBe(false);
        expect(optLongs.has('--tolerance')).toBe(false);
        expect(optLongs.has('--iteration-duration')).toBe(false);
      }

      const autoCmd = byName.get('auto')!;
      const autoSubByName = new Map(autoCmd.commands.map((c) => [c.name(), c]));
      expect(Array.from(autoSubByName.keys())).toEqual(
        expect.arrayContaining(['run', 'plan', 'calibrate', 'history']),
      );

      const historySubcommands = autoSubByName.get('history')?.commands.map((c) => c.name()) ?? [];
      expect(historySubcommands).toEqual(
        expect.arrayContaining(['ls', 'show', 'rm', 'export', 'import']),
      );

      // Verify grouped --help output
      const rootHelp = program.helpInformation();
      expect(rootHelp).toContain('Execution:');
      expect(rootHelp).toContain('Auto-sizing:');
      expect(rootHelp).toContain('Cluster Lifecycle:');
      expect(rootHelp).toContain('Setup & Diagnostics:');

      const runHelp = byName.get('run')!.helpInformation();
      expect(runHelp).toContain('Execution & Lifecycle Options:');
      expect(runHelp).toContain('Environment & Script Options:');
      expect(runHelp).toContain('Overrides & Metadata Options:');

      const autoRunHelp = autoSubByName.get('run')!.helpInformation();
      expect(autoRunHelp).toContain('Auto-sizing Options:');
      expect(autoRunHelp).toContain('Execution & Lifecycle Options:');
      expect(autoRunHelp).toContain('Environment & Script Options:');
      expect(autoRunHelp).toContain('Overrides & Metadata Options:');
    });

    test('enforces strict §5.2 short-flag allowlist and zero collisions across the entire tree', () => {
      const program = createProgram();
      const usages = collectShortFlagUsages(program);

      const globalShorts = new Set(
        program.options.map((o) => o.short).filter((s): s is string => Boolean(s)),
      );
      expect(globalShorts).toEqual(new Set(['-n', '-P', '-o', '-v', '-q', '-y']));

      // Track per-command duplicates and verify every short flag is allowed
      const seenPerCommand = new Map<string, Set<string>>();

      for (const usage of usages) {
        expect(ALLOWED_SHORT_FLAGS.has(usage.short)).toBe(true);

        const set = seenPerCommand.get(usage.commandPath) ?? new Set<string>();
        expect(set.has(usage.short)).toBe(false);
        set.add(usage.short);
        seenPerCommand.set(usage.commandPath, set);

        // No subcommand may redefine a global short flag
        if (usage.commandPath !== 'k6ctl') {
          expect(globalShorts.has(usage.short)).toBe(false);
        }

        // Verify semantic consistency
        if (usage.short === '-f') expect(usage.long).toBe('--follow');
        if (usage.short === '-e') expect(usage.long).toBe('--env');
        if (usage.short === '-w') {
          expect(['--wait', '--watch']).toContain(usage.long);
        }
      }
    });
  });

  describe('init', () => {
    test('creates valid k6ctl.yaml and updates .gitignore, refuses overwrite without --force (even with -y)', async () => {
      const res = await runCliCommand(['init', '-n', 'perf', '-o', 'json'], { cwd: tmpDir });
      const payload = JSON.parse(res.stdout) as {
        created: boolean;
        namespace: string;
        gitignoreAdded: string[];
      };
      expect(payload.created).toBe(true);
      expect(payload.namespace).toBe('perf');
      expect(payload.gitignoreAdded).toEqual(['.env', 'archive-*.tar', '.k6ctl-last-run.json']);

      const yamlPath = path.join(tmpDir, 'k6ctl.yaml');
      const gitignorePath = path.join(tmpDir, '.gitignore');
      expect(existsSync(yamlPath)).toBe(true);
      expect(existsSync(gitignorePath)).toBe(true);

      // Generated YAML must validate cleanly against v2 Zod schema and use `auto:` (not `smart:`)
      const rawYaml = await fs.readFile(yamlPath, 'utf8');
      expect(rawYaml).toContain('\nauto:\n');
      expect(rawYaml).not.toContain('\nsmart:\n');
      expect(rawYaml).toContain('buildCommand:');
      const loaded = loadConfig({ cwd: tmpDir, env: {} });
      expect(loaded.config.namespace).toBe('perf');
      expect(loaded.config.cleanupPolicy).toBe('on-success');

      // Second run without --force fails even when -y is passed
      await expect(runCliCommand(['init', '-y'], { cwd: tmpDir })).rejects.toThrow(ConfigError);

      // With --force it overwrites cleanly
      const overwrite = await runCliCommand(['init', '--force', '-n', 'staging', '-o', 'json'], {
        cwd: tmpDir,
      });
      const overwritePayload = JSON.parse(overwrite.stdout) as { overwritten: boolean };
      expect(overwritePayload.overwritten).toBe(true);
      expect(loadConfig({ cwd: tmpDir, env: {} }).config.namespace).toBe('staging');
    });
  });

  describe('migrate-config', () => {
    test('converts v1 k6ctl.config.json into valid v2 k6ctl.yaml and supports --dry-run', async () => {
      const v1Config = {
        namespace: 'load-tests',
        parallelism: 4,
        arguments: ['--summary-mode=compact'],
        cleanup: true,
        quiet: false,
        runner: {
          image: 'grafana/k6:1.7.0',
          resources: { requests: { cpu: '500m', memory: '512Mi' } },
        },
        prometheus: {
          serverUrl: 'http://prom:9090/api/v1/write',
        },
        hooks: {
          preRun: [{ name: 'build', command: 'npm run build', timeout: 90 }],
        },
      };
      const v1Path = path.join(tmpDir, 'k6ctl.config.json');
      await fs.writeFile(v1Path, JSON.stringify(v1Config, null, 2), 'utf8');

      // Dry run does not write file and prints clean YAML
      const dry = await runCliCommand(['migrate-config', '--dry-run'], { cwd: tmpDir });
      expect(existsSync(path.join(tmpDir, 'k6ctl.yaml'))).toBe(false);
      const parsedDry = yaml.load(dry.stdout) as Record<string, unknown>;
      expect(parsedDry.namespace).toBe('load-tests');
      expect(parsedDry.cleanupPolicy).toBe('always');

      // Real run writes k6ctl.yaml that passes loadConfig()
      await runCliCommand(['migrate-config', 'k6ctl.config.json', '--out', 'k6ctl.yaml'], {
        cwd: tmpDir,
      });
      const loaded = loadConfig({ cwd: tmpDir, env: {} });
      expect(loaded.config.namespace).toBe('load-tests');
      expect(loaded.config.parallelism).toBe(4);
      expect(loaded.config.cleanupPolicy).toBe('always');
      expect(loaded.config.k6.args).toEqual(['--summary-mode=compact']);
      expect(loaded.config.output.prometheus?.serverUrl).toBe('http://prom:9090/api/v1/write');
      expect(loaded.config.hooks.preRun[0].timeout).toBe('90s');
    });
  });

  describe('completion', () => {
    test('generates bash, zsh, and fish completion scripts with auto subcommands, aliases, and updated flags', async () => {
      for (const shell of ['bash', 'zsh', 'fish'] as const) {
        const res = await runCliCommand(['completion', shell], { cwd: tmpDir });
        expect(res.stdout).toContain('k6ctl');
        expect(res.stdout).toContain('auto');
        expect(res.stdout).toContain('plan');
        expect(res.stdout).toContain('calibrate');
        expect(res.stdout).toContain('migrate-config');
        expect(res.stdout).toContain('list');
        expect(res.stdout).toContain('delete');
        expect(res.stdout).toContain('history');
        expect(res.stdout).toContain('export');
        expect(res.stdout).toContain('import');
        expect(res.stdout).toContain('skip-build');
        expect(res.stdout).not.toContain('--smart');
        expect(res.stdout).not.toContain('--no-smart');
      }

      await expect(runCliCommand(['completion', 'powershell'], { cwd: tmpDir })).rejects.toThrow(
        ValidationError,
      );
    });
  });

  describe('auto history', () => {
    test('supports ls, show, export, import, and rm end-to-end under k6ctl auto history', async () => {
      const storeDir = path.join(tmpDir, 'history-store');
      const store = new HistoryStore(storeDir);

      const saved = await store.saveCalibration(
        { codeHash: 'abc123def456', context: 'gke-dev', namespace: 'perf', profileKey: 'staging' },
        {
          durationSec: 60,
          scriptName: 'checkout.js',
          scenarios: {
            checkout: { avgSec: 1.2, p50Sec: 1.1, p95Sec: 2.0, p99Sec: 2.8, samples: 120, rate: 5 },
          },
        },
      );

      // Default `auto history` invokes `ls`
      const lsTable = await runCliCommand(['auto', 'history'], { cwd: tmpDir, historyStore: store });
      expect(lsTable.stdout).toContain('checkout.js');
      expect(lsTable.stdout).toContain('abc123def456');

      const lsJson = await runCliCommand(['auto', 'history', 'ls', '-o', 'json'], {
        cwd: tmpDir,
        historyStore: store,
      });
      const records = JSON.parse(lsJson.stdout) as Array<{ id: string }>;
      expect(records).toHaveLength(1);
      expect(records[0].id).toBe(saved.id);

      // `auto history show` works by codeHash or id
      const showJson = await runCliCommand(['auto', 'history', 'show', 'abc123', '-o', 'json'], {
        cwd: tmpDir,
        historyStore: store,
      });
      const shown = JSON.parse(showJson.stdout) as { id: string; scriptName: string };
      expect(shown.id).toBe(saved.id);
      expect(shown.scriptName).toBe('checkout.js');

      // Export to file
      const exportPath = path.join(tmpDir, 'backup.json');
      await runCliCommand(['auto', 'history', 'export', 'backup.json'], {
        cwd: tmpDir,
        historyStore: store,
      });
      expect(existsSync(exportPath)).toBe(true);

      // Remove all with -y
      const rmRes = await runCliCommand(['auto', 'history', 'rm', '--all', '-y', '-o', 'json'], {
        cwd: tmpDir,
        historyStore: store,
      });
      expect(JSON.parse(rmRes.stdout).count).toBe(1);
      expect(await store.list()).toHaveLength(0);

      // Import back from file
      const impRes = await runCliCommand(['auto', 'history', 'import', 'backup.json', '-o', 'json'], {
        cwd: tmpDir,
        historyStore: store,
      });
      expect(JSON.parse(impRes.stdout)).toEqual({ imported: 1, merged: 0, skipped: 0 });
      expect(await store.list()).toHaveLength(1);
    });
  });

  describe('plan, render, and run --dry-run (hermetic unit mocks)', () => {
    beforeEach(() => {
      jest.spyOn(scriptExec, 'inspectScript').mockImplementation(async (scriptPath): Promise<K6InspectResult> => {
        if (scriptPath.endsWith('arrival.js')) {
          return {
            scenarios: {
              browse: {
                executor: 'constant-arrival-rate',
                rate: 50,
                timeUnit: '1s',
                duration: '1m',
                preAllocatedVUs: 1,
                maxVUs: 10,
              },
            },
            totalDuration: '1m30s',
            maxVUs: 10,
          };
        }
        return {
          scenarios: {
            default: {
              executor: 'constant-vus',
              vus: 1,
              duration: '10s',
            },
          },
          totalDuration: '40s',
          maxVUs: 1,
        };
      });

      jest.spyOn(scriptArchive, 'buildScriptArchive').mockImplementation(async (scriptPath, opts) => {
        const archivePath = path.join(opts?.outputDir ?? tmpDir, 'mock-archive.tar');
        await fs.writeFile(archivePath, 'mock-tar-bytes', 'utf8');
        return {
          archivePath,
          archiveFilename: path.basename(archivePath),
          archiveSize: 14,
          scriptPath,
          scriptFilename: path.basename(scriptPath),
          codeHash: 'abcdef123456',
          optionsHash: '654321fedcba',
          hasSetup: false,
          hasTeardown: false,
          usesOpenWithoutSharedArray: false,
        };
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('auto plan --offline -o json keeps stdout 100% valid JSON without log pollution', async () => {
      const arrivalScript = path.join(tmpDir, 'arrival.js');
      await fs.writeFile(
        arrivalScript,
        `import http from 'k6/http';
export const options = {
  scenarios: {
    browse: {
      executor: 'constant-arrival-rate',
      rate: 50,
      timeUnit: '1s',
      duration: '1m',
      preAllocatedVUs: 1,
      maxVUs: 10,
    },
  },
};
export default function () { http.get('https://test.k6.io'); }
`,
        'utf8',
      );

      const res = await runCliCommand(
        ['auto', 'plan', arrivalScript, '--offline', '--iteration-duration', '2s', '-o', 'json', '-v'],
        { cwd: tmpDir, historyStore: new HistoryStore(path.join(tmpDir, 'hist')) },
      );

      // stdout must be strictly parseable JSON even with -v enabled
      const parsed = JSON.parse(res.stdout) as {
        codeHash: string;
        plan: { smartEnabled: boolean; source: string; parallelism: number; scenarios: Array<{ name: string; maxVUs: number }> };
      };
      expect(parsed.codeHash).toHaveLength(12);
      expect(parsed.plan.smartEnabled).toBe(true);
      expect(parsed.plan.source).toBe('explicit');
      expect(parsed.plan.scenarios[0].name).toBe('browse');
      expect(parsed.plan.scenarios[0].maxVUs).toBeGreaterThanOrEqual(100);
    });

    test('render --redact outputs clean multi-doc YAML with secrets redacted and supports passthrough args', async () => {
      const res = await runCliCommand(
        [
          'render',
          sampleScript1,
          '--name',
          'my-render-test',
          '--env-secret',
          '-e',
          'BASE_URL=https://staging.example.com',
          '-e',
          'API_TOKEN=super-secret-value-999',
          '--redact',
          '--',
          '--http-debug',
        ],
        { cwd: tmpDir, historyStore: new HistoryStore(path.join(tmpDir, 'hist')) },
      );

      expect(res.stdout).not.toContain('super-secret-value-999');
      expect(res.stdout).toContain(REDACTED_VALUE);

      const docs = yaml.loadAll(res.stdout) as Array<Record<string, unknown>>;
      expect(docs).toHaveLength(2);
      expect(docs[0].kind).toBe('Secret');
      expect((docs[0].stringData as Record<string, string>).API_TOKEN).toBe(REDACTED_VALUE);
      expect(docs[1].kind).toBe('TestRun');

      const spec = docs[1].spec as { arguments?: string; args?: string[] };
      const joinedArgs = spec.args ? spec.args.join(' ') : (spec.arguments ?? '');
      expect(joinedArgs).toContain('--http-debug');
    });

    test('separates direct run (smartEnabled=false) from auto run (smartEnabled=true) and rejects --parallelism auto', async () => {
      await fs.writeFile(
        path.join(tmpDir, 'k6ctl.yaml'),
        'namespace: perf\nparallelism: 4\nauto:\n  tolerance: 3\n',
        'utf8',
      );

      // Direct `k6ctl run` uses config parallelism=4 and smartEnabled=false
      const directRun = await runCliCommand(
        ['run', sampleScript1, '--dry-run', '-o', 'json'],
        { cwd: tmpDir, historyStore: new HistoryStore(path.join(tmpDir, 'hist')) },
      );
      const trDirect = JSON.parse(directRun.stdout) as {
        spec: { parallelism: number };
        metadata: { namespace: string; annotations: Record<string, string> };
      };
      expect(trDirect.metadata.namespace).toBe('perf');
      expect(trDirect.spec.parallelism).toBe(4);
      expect(JSON.parse(trDirect.metadata.annotations['k6ctl.io/smart-plan']).smartEnabled).toBe(
        false,
      );

      // `--parallelism auto` is rejected on direct run
      await expect(
        runCliCommand(['run', sampleScript1, '--parallelism', 'auto', '--dry-run'], {
          cwd: tmpDir,
          historyStore: new HistoryStore(path.join(tmpDir, 'hist')),
        }),
      ).rejects.toThrow(ValidationError);

      // `k6ctl auto run` ignores config.parallelism when CLI --parallelism is omitted, and supports passthrough `--`
      const autoComputed = await runCliCommand(
        ['auto', 'run', sampleScript1, '--dry-run', '-o', 'json', '--', '--http-debug'],
        { cwd: tmpDir, historyStore: new HistoryStore(path.join(tmpDir, 'hist')) },
      );
      const trAuto = JSON.parse(autoComputed.stdout) as {
        spec: { parallelism: number; args?: string[]; arguments?: string };
        metadata: { namespace: string; annotations: Record<string, string> };
      };
      expect(trAuto.metadata.namespace).toBe('perf');
      expect(trAuto.spec.parallelism).toBe(1);
      expect(JSON.parse(trAuto.metadata.annotations['k6ctl.io/smart-plan']).smartEnabled).toBe(
        true,
      );
      const joinedArgs = trAuto.spec.args ? trAuto.spec.args.join(' ') : (trAuto.spec.arguments ?? '');
      expect(joinedArgs).toContain('--http-debug');

      // `k6ctl auto run --parallelism 3` fixes pod count while keeping auto sizing enabled
      const autoPinned = await runCliCommand(
        ['auto', 'run', sampleScript1, '--parallelism', '3', '--dry-run', '-o', 'json'],
        { cwd: tmpDir, historyStore: new HistoryStore(path.join(tmpDir, 'hist')) },
      );
      const trPinned = JSON.parse(autoPinned.stdout) as {
        spec: { parallelism: number };
        metadata: { annotations: Record<string, string> };
      };
      expect(trPinned.spec.parallelism).toBe(3);
      expect(JSON.parse(trPinned.metadata.annotations['k6ctl.io/smart-plan']).smartEnabled).toBe(
        true,
      );
    });

    test('registers --skip-build on run, render, auto run, auto plan, and auto calibrate and skips script.buildCommand when passed', async () => {
      const program = createProgram();
      for (const cmdName of ['run', 'render']) {
        const sub = program.commands.find((c) => c.name() === cmdName);
        expect(sub?.options.some((o) => o.long === '--skip-build')).toBe(true);
      }
      const autoCmd = program.commands.find((c) => c.name() === 'auto')!;
      for (const subName of ['run', 'plan', 'calibrate']) {
        const sub = autoCmd.commands.find((c) => c.name() === subName);
        expect(sub?.options.some((o) => o.long === '--skip-build')).toBe(true);
      }

      await fs.writeFile(
        path.join(tmpDir, 'k6ctl.yaml'),
        'script:\n  buildCommand: node -e "process.exit(42)"\n',
        'utf8',
      );

      // Without --skip-build, failing buildCommand aborts auto plan
      await expect(
        runCliCommand(['auto', 'plan', sampleScript1, '--offline', '-o', 'json'], {
          cwd: tmpDir,
          historyStore: new HistoryStore(path.join(tmpDir, 'hist')),
        }),
      ).rejects.toThrow(K6ctlError);

      // With --skip-build, auto plan succeeds without executing buildCommand
      const res = await runCliCommand(
        ['auto', 'plan', sampleScript1, '--offline', '--skip-build', '-o', 'json'],
        {
          cwd: tmpDir,
          historyStore: new HistoryStore(path.join(tmpDir, 'hist')),
        },
      );
      expect(JSON.parse(res.stdout).scriptName).toBe(path.basename(sampleScript1));
    });
  });

  describe('doctor & image parity (fix B16)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('parseRunnerImageTag handles semver, :latest, ports, and digests', () => {
      expect(parseRunnerImageTag('grafana/k6:latest').isLatest).toBe(true);
      expect(parseRunnerImageTag('grafana/k6').isLatest).toBe(true);
      expect(parseRunnerImageTag('grafana/k6:1.7.0').semver).toMatchObject({
        major: 1,
        minor: 7,
        patch: 0,
      });
      expect(parseRunnerImageTag('localhost:5000/perf/xk6:v2.3.0@sha256:abc').semver).toMatchObject({
        major: 2,
        minor: 3,
        patch: 0,
      });
    });

    test('doctor succeeds with warnings when optional RBAC is missing and fails with Role YAML when required RBAC is missing', async () => {
      jest.spyOn(scriptExec, 'getK6Version').mockResolvedValue('1.7.0');

      // Optional capabilities missing -> exit 0 (resolves) with warnings
      const okClient = createMockDoctorK8sClient({
        nodes: false,
        'pods/proxy': false,
      });
      const okRes = await runCliCommand(['doctor', '-o', 'json'], {
        cwd: tmpDir,
        k8sClientFactory: () => okClient,
      });
      const okJson = JSON.parse(okRes.stdout) as { ok: boolean; checks: Array<{ status: string }> };
      expect(okJson.ok).toBe(true);
      expect(okJson.checks.some((c) => c.status === 'warn')).toBe(true);

      // Required RBAC missing -> throws RunExecutionError(1, alreadyReported) and emits Role YAML
      const deniedClient = createMockDoctorK8sClient({
        testruns: false,
        configmaps: false,
      });
      const out = createCaptureStream();
      const err = createCaptureStream();
      const program = createProgram({
        cwd: tmpDir,
        env: { ...process.env, NO_COLOR: '1' },
        stdout: out.stream,
        stderr: err.stream,
        k8sClientFactory: () => deniedClient,
        exitOverride: true,
      });

      let caught: unknown;
      try {
        await program.parseAsync(['doctor'], { from: 'user' });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(RunExecutionError);
      expect((caught as K6ctlError).exitCode).toBe(ExitCode.ERROR);
      expect((caught as K6ctlError).alreadyReported).toBe(true);
      expect(out.read()).toContain('kind: Role');
      expect(out.read()).toContain('testruns');
    });
  });

  describe('typed error handling & v1 bug fixes (B2, B3, B10)', () => {
    test('fails with ValidationError (exit 1) when script file does not exist', async () => {
      let caught: unknown;
      try {
        await runCliCommand(['auto', 'plan', 'missing-script.js', '--offline'], { cwd: tmpDir });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as K6ctlError).exitCode).toBe(ExitCode.ERROR);
    });

    test('fails fast without hanging when no script arg is given in non-TTY (fix B10)', async () => {
      let caught: unknown;
      try {
        await runCliCommand(['run', '--dry-run'], { cwd: tmpDir });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as Error).message).toMatch(/TTY/i);
      expect((caught as K6ctlError).exitCode).toBe(ExitCode.ERROR);
    });

    test('fails fatally with ConfigError (exit 1) when .env file has invalid syntax (fix B2)', async () => {
      await fs.writeFile(path.join(tmpDir, '.env'), 'BROKEN LINE WITHOUT EQUALS\n', 'utf8');
      let caught: unknown;
      try {
        await runCliCommand(['render', sampleScript1], { cwd: tmpDir });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect((caught as K6ctlError).exitCode).toBe(ExitCode.ERROR);
    });

    test('centralized main() sets non-zero exitCode and emits JSON error on stderr (fix B3)', async () => {
      const prevExitCode = process.exitCode;
      let capturedStderr = '';
      let capturedStdout = '';

      const stderrSpy = jest
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          capturedStderr += String(chunk);
          return true;
        });
      const stdoutSpy = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          capturedStdout += String(chunk);
          return true;
        });

      try {
        process.exitCode = 0;
        await main(['node', 'k6ctl', 'auto', 'plan', path.join(tmpDir, 'nope.js'), '--offline', '-o', 'json']);
        expect(process.exitCode).toBe(ExitCode.ERROR);
        expect(capturedStdout).toBe('');
        const parsedErr = JSON.parse(capturedStderr) as {
          error: { type: string; exitCode: number; message: string };
        };
        expect(parsedErr.error.type).toBe('ValidationError');
        expect(parsedErr.error.exitCode).toBe(1);
      } finally {
        stderrSpy.mockRestore();
        stdoutSpy.mockRestore();
        process.exitCode = prevExitCode;
      }
    });
  });
});
