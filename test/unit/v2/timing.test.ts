import { Writable } from 'node:stream';
import { afterEach, describe, expect, test } from '@jest/globals';
import { resetColorEnabled } from '../../../src/ui/colors';
import { configureLogger } from '../../../src/ui/logger';
import { formatTimingMs, PhaseTimer } from '../../../src/ui/timing';

function createMemoryStream(): { stream: Writable; output: () => string } {
  let buf = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      cb();
    },
  });
  return { stream, output: () => buf };
}

describe('timing (formatTimingMs & PhaseTimer)', () => {
  afterEach(() => {
    resetColorEnabled();
    configureLogger({ level: 'info', outputFormat: 'table', noColor: false, stream: process.stderr });
  });

  test('formatTimingMs formats sub-10ms, sub-second, and second ranges cleanly', () => {
    expect(formatTimingMs(-5)).toBe('0.0ms');
    expect(formatTimingMs(Number.NaN)).toBe('0.0ms');
    expect(formatTimingMs(0)).toBe('0.0ms');
    expect(formatTimingMs(3.24)).toBe('3.2ms');
    expect(formatTimingMs(9.94)).toBe('9.9ms');
    expect(formatTimingMs(9.95)).toBe('10ms');
    expect(formatTimingMs(420)).toBe('420ms');
    expect(formatTimingMs(999.4)).toBe('999ms');
    expect(formatTimingMs(999.5)).toBe('1.00s');
    expect(formatTimingMs(1234)).toBe('1.23s');
    expect(formatTimingMs(12345)).toBe('12.35s');
  });

  test('PhaseTimer measures sync/async phases, records failures, and emits debug logs only in debug level', async () => {
    const { stream, output } = createMemoryStream();
    configureLogger({ level: 'debug', noColor: true, stream });

    const timer = new PhaseTimer();
    const syncVal = await timer.measure('sync.phase', () => 42);
    expect(syncVal).toBe(42);

    const asyncVal = await timer.measure('async.phase', async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return 'ok';
    });
    expect(asyncVal).toBe('ok');

    await expect(
      timer.measure('failing.phase', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    timer.record('manual.phase', 1234);

    const entries = timer.getEntries();
    expect(entries.map((e) => e.label)).toEqual([
      'sync.phase',
      'async.phase',
      'failing.phase',
      'manual.phase',
    ]);
    expect(entries[1].durationMs).toBeGreaterThanOrEqual(5);
    expect(entries[3].durationMs).toBe(1234);
    expect(timer.totalMs()).toBeGreaterThanOrEqual(5);

    timer.logSummary('testRun');

    const text = output();
    expect(text).toContain('[debug] timing: sync.phase (');
    expect(text).toContain('[debug] timing: async.phase (');
    expect(text).toContain('[debug] timing: failing.phase (');
    expect(text).toContain('[debug] timing: manual.phase (1.23s)');
    expect(text).toMatch(
      /\[debug\] timing summary \(testRun\): total=\S+ \| sync\.phase=\S+, async\.phase=\S+, failing\.phase=\S+, manual\.phase=1\.23s/,
    );
  });

  test('PhaseTimer records entries in memory without writing logs when debug is disabled', async () => {
    const { stream, output } = createMemoryStream();
    configureLogger({ level: 'info', noColor: true, stream });

    const timer = new PhaseTimer();
    await timer.measure('quiet.phase', () => 'done');
    timer.record('manual.quiet', 50);
    timer.logSummary('quietRun');

    expect(timer.getEntries().map((e) => e.label)).toEqual(['quiet.phase', 'manual.quiet']);
    expect(output()).toBe('');
  });

  test('logSummary handles empty entries cleanly', () => {
    const { stream, output } = createMemoryStream();
    configureLogger({ level: 'debug', noColor: true, stream });

    const timer = new PhaseTimer();
    timer.logSummary('empty');

    expect(output()).toMatch(/^\[debug\] timing summary \(empty\): total=\S+\n$/);
  });
});
