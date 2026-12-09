import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { ConfigError } from '../../../src/core/errors';
import {
  findConfigFile,
  loadConfig,
  parseProfileList,
  resolveUserIdentity,
} from '../../../src/core/config/loader';

describe('config loader (§6)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k6ctl-loader-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('findConfigFile walks upward and prefers k6ctl.yaml > k6ctl.yml > k6ctl.json', () => {
    const nested = path.join(tmpDir, 'a', 'b', 'c');
    fs.mkdirSync(nested, { recursive: true });

    const rootYaml = path.join(tmpDir, 'k6ctl.yaml');
    fs.writeFileSync(rootYaml, 'namespace: root-ns\n', 'utf8');
    expect(findConfigFile(nested)).toBe(rootYaml);

    const midYml = path.join(tmpDir, 'a', 'k6ctl.yml');
    fs.writeFileSync(midYml, 'namespace: mid-ns\n', 'utf8');
    expect(findConfigFile(nested)).toBe(midYml);

    const leafJson = path.join(nested, 'k6ctl.json');
    fs.writeFileSync(leafJson, '{"namespace":"leaf-ns"}', 'utf8');
    expect(findConfigFile(nested)).toBe(leafJson);
  });

  test('loads defaults when no config file exists', () => {
    const loaded = loadConfig({ cwd: tmpDir, env: { K6CTL_USER: 'tester' } });
    expect(loaded.configPath).toBeUndefined();
    expect(loaded.configDir).toBe(path.resolve(tmpDir));
    expect(loaded.config.namespace).toBe('default');
    expect(loaded.config.cleanupPolicy).toBe('on-success');
    expect(loaded.config.envAsSecret).toBe(false);
    expect(loaded.config.runner.image).toBe('grafana/k6:latest');
    expect(loaded.config.runner.securityContext).toEqual({});
    expect(loaded.config.operator).toEqual({ argsMode: 'auto', disableInitializer: false });
    expect(loaded.config.k6).toEqual({
      binary: 'k6',
      summaryMode: 'full',
      args: [],
      quiet: true,
      separate: false,
    });
    expect(loaded.config.smart.historyMaxAgeDays).toBe(14);
    expect(loaded.runtime).toEqual({ output: 'table', noColor: false, yes: false });
    expect(loaded.user).toBe('tester');
    expect(loaded.sources.namespace).toBe('default');
  });

  test('composes multiple profiles left-to-right and supports null deletion & inactive profile vars', () => {
    const cfgPath = path.join(tmpDir, 'k6ctl.yaml');
    fs.writeFileSync(
      cfgPath,
      [
        'namespace: base-ns',
        'context: base-ctx',
        'env:',
        '  BASE_URL: https://base.example.com',
        '  TO_REMOVE: old',
        'runner:',
        '  resources:',
        '    requests: { cpu: 1, memory: 1Gi }',
        'profiles:',
        '  preprod:',
        '    namespace: perf-preprod',
        '    env:',
        '      BASE_URL: https://preprod.example.com',
        '      TO_REMOVE: null',
        '  smoke:',
        '    smart: { enabled: true }',
        '    runner:',
        '      resources:',
        '        requests: { cpu: 250m }',
        '  prod:',
        '    env:',
        '      PROD_SECRET: ${MUST_NOT_FAIL_WHEN_INACTIVE}',
      ].join('\n'),
      'utf8',
    );

    const loaded = loadConfig({
      cwd: tmpDir,
      profiles: ['preprod,smoke'],
      env: { K6CTL_USER: 'alice' },
    });

    expect(loaded.activeProfiles).toEqual(['preprod', 'smoke']);
    expect(loaded.config.namespace).toBe('perf-preprod');
    expect(loaded.config.context).toBe('base-ctx');
    expect(loaded.config.env).toEqual({ BASE_URL: 'https://preprod.example.com' });
    expect(loaded.config.smart.enabled).toBe(true);
    expect(loaded.config.runner.resources?.requests).toEqual({ cpu: '250m', memory: '1Gi' });
    expect(loaded.sources.namespace).toBe('profile:preprod');
    expect(loaded.sources['smart.enabled']).toBe('profile:smoke');
  });

  test('enforces full precedence: CLI > K6CTL_* > profiles > base > defaults', () => {
    const cfgPath = path.join(tmpDir, 'k6ctl.yaml');
    fs.writeFileSync(
      cfgPath,
      [
        'namespace: base-ns',
        'context: base-ctx',
        'k6:',
        '  binary: k6-base',
        'profiles:',
        '  staging:',
        '    namespace: profile-ns',
        '    context: profile-ctx',
        '    k6:',
        '      binary: k6-profile',
      ].join('\n'),
      'utf8',
    );

    // K6CTL_* beats profile and base
    const fromEnv = loadConfig({
      cwd: tmpDir,
      env: {
        K6CTL_PROFILE: 'staging',
        K6CTL_NAMESPACE: 'env-ns',
        K6CTL_CONTEXT: 'env-ctx',
        K6CTL_BINARY: 'k6-env',
        K6CTL_OUTPUT: 'json',
        K6CTL_NO_COLOR: '1',
        K6CTL_YES: 'true',
        K6CTL_USER: 'ci-bot',
      },
    });
    expect(fromEnv.config.namespace).toBe('env-ns');
    expect(fromEnv.config.context).toBe('env-ctx');
    expect(fromEnv.config.k6.binary).toBe('k6-env');
    expect(fromEnv.runtime).toEqual({ output: 'json', noColor: true, yes: true });
    expect(fromEnv.sources.namespace).toBe('env');
    expect(fromEnv.sources['k6.binary']).toBe('env');
    expect(fromEnv.sources.output).toBe('env');

    // CLI beats K6CTL_*
    const fromCli = loadConfig({
      cwd: tmpDir,
      env: {
        K6CTL_PROFILE: 'staging',
        K6CTL_NAMESPACE: 'env-ns',
        K6CTL_CONTEXT: 'env-ctx',
        K6CTL_BINARY: 'k6-env',
        K6CTL_OUTPUT: 'json',
        K6CTL_NO_COLOR: '1',
        K6CTL_YES: 'false',
        K6CTL_USER: 'ci-bot',
      },
      namespace: 'cli-ns',
      context: 'cli-ctx',
      binary: 'k6-cli',
      output: 'yaml',
      noColor: false,
      yes: true,
      image: 'custom/k6:2.3',
    });
    expect(fromCli.config.namespace).toBe('cli-ns');
    expect(fromCli.config.context).toBe('cli-ctx');
    expect(fromCli.config.k6.binary).toBe('k6-cli');
    expect(fromCli.config.runner.image).toBe('custom/k6:2.3');
    expect(fromCli.runtime).toEqual({ output: 'yaml', noColor: false, yes: true });
    expect(fromCli.sources.namespace).toBe('cli');
    expect(fromCli.sources['runner.image']).toBe('cli');
    expect(fromCli.sources.output).toBe('cli');
  });

  test('resolves hooks.*.workingDir relative to configDir even when invoked from subdirectory (§6.1)', () => {
    const subDir = path.join(tmpDir, 'tests', 'checkout');
    fs.mkdirSync(subDir, { recursive: true });

    const cfgPath = path.join(tmpDir, 'k6ctl.yaml');
    fs.writeFileSync(
      cfgPath,
      [
        'hooks:',
        '  preRun:',
        '    - name: build',
        '      command: npm run build',
        '      workingDir: ./scripts',
        '      timeout: 120s',
        '    - name: default-dir',
        '      command: echo hi',
        '  postRun:',
        '    - name: notify',
        '      command: ./notify.sh',
        '      workingDir: /tmp/fixed',
      ].join('\n'),
      'utf8',
    );

    const loaded = loadConfig({ cwd: subDir, env: { K6CTL_USER: 'dev' } });
    expect(loaded.configDir).toBe(path.resolve(tmpDir));
    expect(loaded.config.hooks.preRun[0].workingDir).toBe(path.resolve(tmpDir, 'scripts'));
    expect(loaded.config.hooks.preRun[1].workingDir).toBe(path.resolve(tmpDir));
    expect(loaded.config.hooks.postRun[0].workingDir).toBe('/tmp/fixed');
  });

  test('throws ConfigError on unknown profile, missing explicit config, or invalid K6CTL_OUTPUT', () => {
    const cfgPath = path.join(tmpDir, 'k6ctl.yaml');
    fs.writeFileSync(cfgPath, 'namespace: perf\nprofiles:\n  smoke: {}\n', 'utf8');

    expect(() => loadConfig({ cwd: tmpDir, profiles: 'missing', env: {} })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: tmpDir, configPath: 'does-not-exist.yaml', env: {} }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: tmpDir, env: { K6CTL_OUTPUT: 'xml' } }),
    ).toThrow(ConfigError);
  });

  test('gives migration hint when loading a v1 config file', () => {
    const v1Path = path.join(tmpDir, 'k6ctl.config.json');
    fs.writeFileSync(
      v1Path,
      JSON.stringify({ namespace: 'perf', cleanup: true, arguments: ['--paused'] }),
      'utf8',
    );

    try {
      loadConfig({ cwd: tmpDir, configPath: v1Path, env: {} });
      throw new Error('Expected ConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).hint).toContain('migrate-config');
    }
  });

  test('parseProfileList supports comma-separated and repeated values', () => {
    expect(parseProfileList('preprod,smoke')).toEqual(['preprod', 'smoke']);
    expect(parseProfileList(['preprod,smoke', 'debug'])).toEqual(['preprod', 'smoke', 'debug']);
    expect(parseProfileList(undefined)).toEqual([]);
  });

  test('resolveUserIdentity follows K6CTL_USER > GITHUB_ACTOR > GITLAB_USER_LOGIN > USER', () => {
    expect(
      resolveUserIdentity(
        { K6CTL_USER: 'Germán Pérez', GITHUB_ACTOR: 'gh-user', USER: 'os-user' },
        tmpDir,
      ),
    ).toBe('german-perez');

    expect(
      resolveUserIdentity(
        { GITHUB_ACTOR: 'octocat', GITLAB_USER_LOGIN: 'gl-user' },
        tmpDir,
      ),
    ).toBe('octocat');

    expect(resolveUserIdentity({ GITLAB_USER_LOGIN: 'ci.runner' }, tmpDir)).toBe('ci.runner');
  });
});
