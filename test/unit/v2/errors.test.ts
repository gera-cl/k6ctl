import { describe, expect, test } from '@jest/globals';
import yaml from 'js-yaml';
import {
  CapacityError,
  ClusterError,
  ConfigError,
  ExitCode,
  formatError,
  K6ctlError,
  pickWorstExitCode,
  RunExecutionError,
  ScriptError,
  TimeoutError,
  UserAbortError,
  ValidationError,
} from '../../../src/core/errors';

describe('errors & exit codes', () => {
  test('ExitCode constants match §5.4 specification', () => {
    expect(ExitCode.OK).toBe(0);
    expect(ExitCode.ERROR).toBe(1);
    expect(ExitCode.TIMEOUT).toBe(2);
    expect(ExitCode.CAPACITY_EXCEEDED).toBe(3);
    expect(ExitCode.THRESHOLDS_FAILED).toBe(99);
    expect(ExitCode.STOPPED).toBe(103);
    expect(ExitCode.SCRIPT_ERROR).toBe(107);
    expect(ExitCode.ABORTED).toBe(108);
    expect(ExitCode.INTERRUPTED).toBe(130);
    expect(ExitCode.OOM_KILLED).toBe(137);
  });

  test('typed error subclasses assign expected exit codes and metadata', () => {
    const cause = new Error('root cause');
    const cfg = new ConfigError('bad config', { hint: 'check yaml', details: { key: 'ns' }, cause });
    expect(cfg).toBeInstanceOf(Error);
    expect(cfg).toBeInstanceOf(K6ctlError);
    expect(cfg.name).toBe('ConfigError');
    expect(cfg.exitCode).toBe(ExitCode.ERROR);
    expect(cfg.hint).toBe('check yaml');
    expect(cfg.details).toEqual({ key: 'ns' });
    expect(cfg.cause).toBe(cause);

    expect(new ValidationError('invalid').exitCode).toBe(1);
    expect(new ClusterError('k8s down').exitCode).toBe(1);
    expect(new TimeoutError('timed out').exitCode).toBe(2);
    expect(new CapacityError('no room').exitCode).toBe(3);
    expect(new ScriptError('bad script').exitCode).toBe(1);
    expect(new UserAbortError().exitCode).toBe(130);

    const runErrNumeric = new RunExecutionError('thresholds failed', ExitCode.THRESHOLDS_FAILED, {
      hint: 'review p95',
    });
    expect(runErrNumeric.exitCode).toBe(99);
    expect(runErrNumeric.hint).toBe('review p95');

    const runErrOpts = new RunExecutionError('aborted', { exitCode: ExitCode.ABORTED });
    expect(runErrOpts.exitCode).toBe(108);
  });

  describe('pickWorstExitCode priority hierarchy (§5.4)', () => {
    test('returns 0 for empty list or all zeros', () => {
      expect(pickWorstExitCode([])).toBe(0);
      expect(pickWorstExitCode([0, 0, 0])).toBe(0);
    });

    test('follows exact k6 domain hierarchy: 107 > 108 > 103 > 99 > 0', () => {
      expect(pickWorstExitCode([0, 99])).toBe(99);
      expect(pickWorstExitCode([99, 103])).toBe(103);
      expect(pickWorstExitCode([103, 108])).toBe(108);
      expect(pickWorstExitCode([108, 107])).toBe(107);
      expect(pickWorstExitCode([0, 99, 103, 108, 107])).toBe(107);
      expect(pickWorstExitCode([107, 108, 103, 99, 0])).toBe(107);
    });

    test('infra/OOM/non-standard codes outrank script error (107)', () => {
      expect(pickWorstExitCode([107, 1])).toBe(1);
      expect(pickWorstExitCode([107, 137])).toBe(137);
      expect(pickWorstExitCode([107, 139])).toBe(139);
      expect(pickWorstExitCode([99, 2])).toBe(2);
    });

    test('prefers 137 (OOMKilled) over generic 1 regardless of order', () => {
      expect(pickWorstExitCode([1, 137])).toBe(137);
      expect(pickWorstExitCode([137, 1])).toBe(137);
      expect(pickWorstExitCode([0, 99, 1, 107, 137])).toBe(137);
    });

    test('prefers specific infra code over generic 1', () => {
      expect(pickWorstExitCode([1, 139])).toBe(139);
      expect(pickWorstExitCode([139, 1])).toBe(139);
    });
  });

  describe('formatError', () => {
    test('formats table output with hint and optional verbose cause/stack', () => {
      const err = new CapacityError('Plan requires 12 pods', {
        hint: 'Try --tolerance 2',
        cause: new Error('insufficient cpu'),
      });

      const concise = formatError(err, { output: 'table', verbose: false });
      expect(concise.exitCode).toBe(ExitCode.CAPACITY_EXCEEDED);
      expect(concise.message).toContain('Error: Plan requires 12 pods');
      expect(concise.message).toContain('Hint: Try --tolerance 2');
      expect(concise.message).not.toContain('Cause:');

      const detailed = formatError(err, { output: 'table', verbose: true });
      expect(detailed.message).toContain('Cause: insufficient cpu');
      expect(detailed.message).toContain('CapacityError');
    });

    test('formats structured JSON output cleanly', () => {
      const err = new TimeoutError('Wait timed out', { details: { waitedSec: 300 } });
      const res = formatError(err, { output: 'json' });
      expect(res.exitCode).toBe(ExitCode.TIMEOUT);
      const parsed = JSON.parse(res.message);
      expect(parsed.error).toMatchObject({
        type: 'TimeoutError',
        message: 'Wait timed out',
        exitCode: 2,
        details: { waitedSec: 300 },
      });
    });

    test('formats structured YAML output cleanly', () => {
      const err = new RunExecutionError('Thresholds failed', ExitCode.THRESHOLDS_FAILED);
      const res = formatError(err, { output: 'yaml' });
      expect(res.exitCode).toBe(99);
      const parsed = yaml.load(res.message) as { error: Record<string, unknown> };
      expect(parsed.error.type).toBe('RunExecutionError');
      expect(parsed.error.exitCode).toBe(99);
    });

    test('omits cause and stack for UserAbortError even when verbose is true', () => {
      const err = new UserAbortError('Deployment cancelled by user.', {
        cause: new Error('SIGINT'),
      });

      const table = formatError(err, { output: 'table', verbose: true });
      expect(table.exitCode).toBe(ExitCode.INTERRUPTED);
      expect(table.message).toBe('Error: Deployment cancelled by user.');
      expect(table.message).not.toContain('Cause:');
      expect(table.message).not.toContain('UserAbortError');

      const jsonRes = formatError(err, { output: 'json', verbose: true });
      const parsedJson = JSON.parse(jsonRes.message) as { error: Record<string, unknown> };
      expect(parsedJson.error).toEqual({
        type: 'UserAbortError',
        message: 'Deployment cancelled by user.',
        exitCode: ExitCode.INTERRUPTED,
      });
      expect(parsedJson.error.cause).toBeUndefined();
      expect(parsedJson.error.stack).toBeUndefined();

      const yamlRes = formatError(err, { output: 'yaml', verbose: true });
      const parsedYaml = yaml.load(yamlRes.message) as { error: Record<string, unknown> };
      expect(parsedYaml.error.cause).toBeUndefined();
      expect(parsedYaml.error.stack).toBeUndefined();
    });

    test('handles plain Error and non-Error throwables', () => {
      const plain = formatError(new Error('boom'));
      expect(plain.exitCode).toBe(1);
      expect(plain.message).toContain('Error: boom');

      const str = formatError('unexpected failure');
      expect(str.exitCode).toBe(1);
      expect(str.message).toContain('Error: unexpected failure');
    });
  });
});
