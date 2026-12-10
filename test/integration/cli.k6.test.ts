import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import yaml from 'js-yaml';
import { createProgram } from '../../src/cli/program';
import { HistoryStore } from '../../src/core/smart/history';
import { resetColorEnabled } from '../../src/ui/colors';
import { clearSecrets, configureLogger, REDACTED_VALUE } from '../../src/ui/logger';

const sampleScript1 = path.resolve(__dirname, '..', 'samples', 'k6_script_sample_1.js');

function createCaptureStream(): { stream: Writable; read: () => string } {
  let content = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      content += chunk.toString();
      cb();
    },
  });
  return { stream, read: () => content };
}

describe('CLI v2 integration with real local k6 binary', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-cli-int-'));
    resetColorEnabled();
    clearSecrets();
    configureLogger({ level: 'info', outputFormat: 'table', noColor: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    resetColorEnabled();
    clearSecrets();
  });

  test('plan --offline -o json works end-to-end against real k6 and keeps stdout pure JSON', async () => {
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

    const out = createCaptureStream();
    const err = createCaptureStream();
    const program = createProgram({
      cwd: tmpDir,
      env: { ...process.env, NO_COLOR: '1' },
      stdout: out.stream,
      stderr: err.stream,
      historyStore: new HistoryStore(path.join(tmpDir, 'hist')),
      exitOverride: true,
    });

    await program.parseAsync(
      ['auto', 'plan', arrivalScript, '--offline', '--iteration-duration', '2s', '-o', 'json', '-v'],
      { from: 'user' },
    );

    const parsed = JSON.parse(out.read()) as {
      codeHash: string;
      plan: {
        smartEnabled: boolean;
        source: string;
        scenarios: Array<{ name: string; maxVUs: number }>;
      };
    };
    expect(parsed.codeHash).toHaveLength(12);
    expect(parsed.plan.smartEnabled).toBe(true);
    expect(parsed.plan.source).toBe('explicit');
    expect(parsed.plan.scenarios[0].name).toBe('browse');
    expect(parsed.plan.scenarios[0].maxVUs).toBeGreaterThanOrEqual(100);
  });

  test('render --redact works end-to-end against real k6 with Secret redaction and passthrough args', async () => {
    const out = createCaptureStream();
    const err = createCaptureStream();
    const program = createProgram({
      cwd: tmpDir,
      env: { ...process.env, NO_COLOR: '1' },
      stdout: out.stream,
      stderr: err.stream,
      historyStore: new HistoryStore(path.join(tmpDir, 'hist')),
      exitOverride: true,
    });

    await program.parseAsync(
      [
        'render',
        sampleScript1,
        '--name',
        'int-render-test',
        '--env-secret',
        '-e',
        'BASE_URL=https://staging.example.com',
        '-e',
        'API_TOKEN=super-secret-value-999',
        '--redact',
        '--',
        '--http-debug',
      ],
      { from: 'user' },
    );

    const stdout = out.read();
    expect(stdout).not.toContain('super-secret-value-999');
    expect(stdout).toContain(REDACTED_VALUE);

    const docs = yaml.loadAll(stdout) as Array<Record<string, unknown>>;
    expect(docs).toHaveLength(2);
    expect(docs[0].kind).toBe('Secret');
    expect(docs[1].kind).toBe('TestRun');
  });
});
