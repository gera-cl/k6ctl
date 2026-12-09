import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { ConfigError } from '../../../src/core/errors';
import { loadEnvFile, parseEnvFlags, resolveEnvVars } from '../../../src/core/config/env';

describe('config env loading, validation, and precedence (§10, B2)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k6ctl-env-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('loadEnvFile', () => {
    test('returns empty result when file does not exist and required=false', () => {
      const missingPath = path.join(tmpDir, '.env.missing');
      expect(loadEnvFile(missingPath)).toEqual({ entries: {}, warnings: [] });
    });

    test('throws ConfigError when file does not exist and required=true', () => {
      const missingPath = path.join(tmpDir, '.env.missing');
      expect(() => loadEnvFile(missingPath, { required: true })).toThrow(ConfigError);
    });

    test('supports UTF-8 values, empty values, comments, export prefix, quotes, and multiline', () => {
      const envPath = path.join(tmpDir, '.env');
      fs.writeFileSync(
        envPath,
        [
          '# Comment line',
          'GREETING=¡Hola España 🚀!',
          'EMPTY_VAL=',
          'EMPTY_QUOTED=""',
          'export EXPORTED_KEY=value_with_equals=123',
          'WITH_INLINE_COMMENT=hello # inline comment',
          'URL_WITH_HASH=https://example.com#anchor',
          'DOUBLE_QUOTED="line1\\nline2\\t\\"quoted\\""',
          "SINGLE_QUOTED='literal\\nno-escape'",
          'MULTILINE="first line',
          'second line"',
        ].join('\n'),
        'utf8',
      );

      const result = loadEnvFile(envPath, { required: true });
      expect(result.warnings).toEqual([]);
      expect(result.entries).toEqual({
        GREETING: '¡Hola España 🚀!',
        EMPTY_VAL: '',
        EMPTY_QUOTED: '',
        EXPORTED_KEY: 'value_with_equals=123',
        WITH_INLINE_COMMENT: 'hello',
        URL_WITH_HASH: 'https://example.com#anchor',
        DOUBLE_QUOTED: 'line1\nline2\t"quoted"',
        SINGLE_QUOTED: 'literal\\nno-escape',
        MULTILINE: 'first line\nsecond line',
      });
    });

    test('throws fatal ConfigError on invalid syntax or invalid variable names (fix B2)', () => {
      const missingEq = path.join(tmpDir, 'bad1.env');
      fs.writeFileSync(missingEq, 'GOOD=1\nINVALID LINE WITHOUT EQUALS\n', 'utf8');
      expect(() => loadEnvFile(missingEq)).toThrow(ConfigError);

      const badName = path.join(tmpDir, 'bad2.env');
      fs.writeFileSync(badName, '123INVALID=value\n', 'utf8');
      expect(() => loadEnvFile(badName)).toThrow(ConfigError);

      const dashName = path.join(tmpDir, 'bad3.env');
      fs.writeFileSync(dashName, 'BAD-NAME=value\n', 'utf8');
      expect(() => loadEnvFile(dashName)).toThrow(ConfigError);

      const missingKey = path.join(tmpDir, 'bad4.env');
      fs.writeFileSync(missingKey, '=onlyvalue\n', 'utf8');
      expect(() => loadEnvFile(missingKey)).toThrow(ConfigError);

      const unterminated = path.join(tmpDir, 'bad5.env');
      fs.writeFileSync(unterminated, 'KEY="unterminated\n', 'utf8');
      expect(() => loadEnvFile(unterminated)).toThrow(ConfigError);
    });

    test('converts deprecated {{SECRETS.name.key}} to secretRef with deprecation warning', () => {
      const envPath = path.join(tmpDir, 'secrets.env');
      fs.writeFileSync(
        envPath,
        'API_TOKEN={{SECRETS.api-creds.token}}\nPLAIN=ok\n',
        'utf8',
      );

      const result = loadEnvFile(envPath);
      expect(result.entries).toEqual({
        API_TOKEN: { secretRef: { name: 'api-creds', key: 'token' } },
        PLAIN: 'ok',
      });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('deprecated');
      expect(result.warnings[0]).toContain('API_TOKEN');
      expect(result.warnings[0]).toContain('secretRef');
    });

    test('throws ConfigError on malformed {{SECRETS...}} syntax', () => {
      const envPath = path.join(tmpDir, 'bad-secret.env');
      fs.writeFileSync(envPath, 'API_TOKEN={{SECRETS.missing_key}}\n', 'utf8');
      expect(() => loadEnvFile(envPath)).toThrow(ConfigError);
    });
  });

  describe('parseEnvFlags', () => {
    test('parses KEY=VAL including values containing = and empty values', () => {
      expect(
        parseEnvFlags([
          'BASE_URL=https://example.com?a=1&b=2',
          'EMPTY=',
          'DUP=first',
          'DUP=second',
        ]),
      ).toEqual({
        BASE_URL: 'https://example.com?a=1&b=2',
        EMPTY: '',
        DUP: 'second',
      });
    });

    test('rejects invalid -e flag format or invalid key', () => {
      expect(() => parseEnvFlags(['NO_EQUALS'])).toThrow(ConfigError);
      expect(() => parseEnvFlags(['=VAL'])).toThrow(ConfigError);
      expect(() => parseEnvFlags(['BAD-KEY=VAL'])).toThrow(ConfigError);
    });
  });

  describe('resolveEnvVars precedence (-e > --env-file > config)', () => {
    test('applies strict precedence and classifies literals, secretRefs, configMapRefs, and sensitiveKeys', () => {
      const envPath = path.join(tmpDir, '.env');
      fs.writeFileSync(
        envPath,
        [
          'SHARED=from-env-file',
          'ONLY_FILE=file-val',
          'DB_PASSWORD={{SECRETS.db-creds.pass}}',
        ].join('\n'),
        'utf8',
      );
      const envFile = loadEnvFile(envPath);

      const resolved = resolveEnvVars(
        {
          SHARED: 'from-config',
          ONLY_CONFIG: 'cfg-val',
          API_TOKEN: { secretRef: { name: 'api', key: 'tok' } },
          REGION: { configMapRef: { name: 'params', key: 'region' } },
          OVERRIDE_SECRET: { secretRef: { name: 'old', key: 'k' } },
        },
        envFile,
        {
          SHARED: 'from-cli',
          OVERRIDE_SECRET: 'cli-plain-override',
          CLI_SECRET_KEY: 'shhh',
        },
      );

      expect(resolved.literals).toEqual({
        SHARED: 'from-cli',
        ONLY_CONFIG: 'cfg-val',
        ONLY_FILE: 'file-val',
        OVERRIDE_SECRET: 'cli-plain-override',
        CLI_SECRET_KEY: 'shhh',
      });
      expect(resolved.secretRefs).toEqual({
        API_TOKEN: { name: 'api', key: 'tok' },
        DB_PASSWORD: { name: 'db-creds', key: 'pass' },
      });
      expect(resolved.configMapRefs).toEqual({
        REGION: { name: 'params', key: 'region' },
      });
      expect(resolved.entries.SHARED.source).toBe('cli');
      expect(resolved.entries.ONLY_FILE.source).toBe('env-file');
      expect(resolved.entries.ONLY_CONFIG.source).toBe('config');
      expect(resolved.warnings).toHaveLength(1);
      expect(resolved.sensitiveKeys).toEqual([
        'API_TOKEN',
        'CLI_SECRET_KEY',
        'DB_PASSWORD',
        'OVERRIDE_SECRET',
      ]);
    });
  });
});
