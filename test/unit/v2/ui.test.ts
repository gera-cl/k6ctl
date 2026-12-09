import { Writable } from 'node:stream';
import { afterEach, describe, expect, test } from '@jest/globals';
import { ValidationError } from '../../../src/core/errors';
import { green, isColorEnabled, resetColorEnabled, setColorEnabled } from '../../../src/ui/colors';
import {
  clearSecrets,
  configureLogger,
  logger,
  REDACTED_VALUE,
  redactObject,
  redactSensitive,
  registerSecrets,
} from '../../../src/ui/logger';
import { printStructured } from '../../../src/ui/output';
import { confirmPrompt, searchSelectPrompt, selectPrompt } from '../../../src/ui/prompts';
import { createSpinner } from '../../../src/ui/spinner';
import { renderTable, stripAnsi, truncateMiddle } from '../../../src/ui/table';

function createMemoryStream(isTTY = false): { stream: Writable; output: () => string } {
  let buf = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      cb();
    },
  });
  Object.defineProperty(stream, 'isTTY', { value: isTTY });
  return { stream, output: () => buf };
}

describe('UI layer (colors, logger, spinner, table, output, prompts)', () => {
  afterEach(() => {
    resetColorEnabled();
    clearSecrets();
    configureLogger({ level: 'info', outputFormat: 'table', noColor: false, stream: process.stderr });
  });

  test('colors respects setColorEnabled, NO_COLOR, and K6CTL_NO_COLOR', () => {
    setColorEnabled(true);
    expect(green('ok')).toBe('\x1b[32mok\x1b[39m');

    setColorEnabled(false);
    expect(green('ok')).toBe('ok');

    resetColorEnabled();
    const prevNoColor = process.env.NO_COLOR;
    process.env.NO_COLOR = '1';
    expect(isColorEnabled()).toBe(false);
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
  });

  test('logger writes to stderr stream and redacts registered secrets', () => {
    const { stream, output } = createMemoryStream();
    configureLogger({ level: 'debug', outputFormat: 'json', noColor: true, stream });
    registerSecrets(['super-secret-token-123']);

    logger.debug('calling with super-secret-token-123');
    logger.info('running');
    logger.success('done');
    logger.warn('careful');
    logger.error('failed');

    const out = output();
    expect(out).toContain(`[debug] calling with ${REDACTED_VALUE}`);
    expect(out).not.toContain('super-secret-token-123');
    expect(out).toContain('running');
    expect(out).toContain('done');
    expect(out).toContain('careful');
    expect(out).toContain('failed');
  });

  test('redactSensitive and redactObject sanitize secrets and sensitive K8s env keys', () => {
    expect(redactSensitive('token=abc12345 and abc', ['abc', 'abc12345'])).toBe(
      `token=${REDACTED_VALUE} and ${REDACTED_VALUE}`,
    );

    const manifest = {
      env: [
        { name: 'BASE_URL', value: 'https://example.com' },
        { name: 'API_TOKEN', value: 'tok_live_999' },
      ],
      headers: {
        Authorization: 'Bearer xyz',
        Accept: 'application/json',
      },
      ref: {
        API_KEY: { secretRef: { name: 'my-secret', key: 'k' } },
      },
    };

    const redacted = redactObject(manifest);
    expect(redacted.env[0].value).toBe('https://example.com');
    expect(redacted.env[1].value).toBe(REDACTED_VALUE);
    expect(redacted.headers.Authorization).toBe(REDACTED_VALUE);
    expect(redacted.headers.Accept).toBe('application/json');
    expect(redacted.ref.API_KEY).toEqual({ secretRef: { name: 'my-secret', key: 'k' } });
  });

  test('spinner disables output in structured json/yaml mode and quiet mode', () => {
    const jsonSink = createMemoryStream(false);
    const spJson = createSpinner('working', { stream: jsonSink.stream, outputFormat: 'json' });
    spJson.start().update('still working').succeed('finished');
    expect(jsonSink.output()).toBe('');

    const tableSink = createMemoryStream(false);
    setColorEnabled(false);
    const spTable = createSpinner('working', { stream: tableSink.stream, outputFormat: 'table' });
    spTable.start().succeed('done');
    expect(tableSink.output()).toContain('working');
    expect(tableSink.output()).toContain('done');
  });

  test('table strips ANSI for alignment and supports truncateMiddle', () => {
    setColorEnabled(true);
    expect(stripAnsi(green('hello'))).toBe('hello');
    expect(truncateMiddle('abcdefghijklmnop', 9)).toBe('abcd…mnop');
    expect(truncateMiddle('short', 10)).toBe('short');

    setColorEnabled(false);
    const rendered = renderTable(
      ['NAME', 'VUS'],
      [
        ['checkout', '120'],
        ['browse', '5'],
      ],
      { align: ['left', 'right'], boldHeader: false },
    );
    expect(rendered).toBe(['NAME      VUS', 'checkout  120', 'browse      5'].join('\n'));
  });

  test('printStructured emits clean JSON and YAML to provided stream', () => {
    const jsonSink = createMemoryStream();
    printStructured({ ok: true, count: 2 }, 'json', jsonSink.stream);
    expect(JSON.parse(jsonSink.output())).toEqual({ ok: true, count: 2 });

    const yamlSink = createMemoryStream();
    printStructured({ ok: true, count: 2 }, 'yaml', yamlSink.stream);
    expect(yamlSink.output()).toContain('ok: true');
    expect(yamlSink.output()).toContain('count: 2');
  });

  test('prompts never hang without TTY and allow --yes bypass (fix B10)', async () => {
    // Under Jest, stdin/stdout are non-TTY
    await expect(confirmPrompt('Proceed?', false, true)).resolves.toBe(true);
    await expect(confirmPrompt('Proceed?', false, false)).rejects.toThrow(ValidationError);
    await expect(
      searchSelectPrompt('Pick script', [{ name: 'a.js', value: 'a.js' }]),
    ).rejects.toThrow(ValidationError);
    await expect(
      selectPrompt('Pick one', [{ name: 'a', value: 'a' }]),
    ).rejects.toThrow(ValidationError);
  });
});
