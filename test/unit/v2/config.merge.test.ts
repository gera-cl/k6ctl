import { describe, expect, test } from '@jest/globals';
import { ConfigError } from '../../../src/core/errors';
import { deepMergeConfig, interpolateEnvVars } from '../../../src/core/config/merge';

describe('config merge & env interpolation', () => {
  describe('deepMergeConfig (§6.4)', () => {
    test('deep merges nested maps without mutating inputs', () => {
      const base = {
        namespace: 'perf',
        runner: {
          image: 'grafana/k6:latest',
          resources: {
            requests: { cpu: '500m', memory: '512Mi' },
            limits: { cpu: '1', memory: '1Gi' },
          },
        },
        env: { A: '1', B: '2' },
      };
      const override = {
        runner: {
          resources: {
            requests: { cpu: '250m' },
          },
        },
        env: { B: '20', C: '30' },
      };

      const merged = deepMergeConfig(base, override);
      expect(merged).toEqual({
        namespace: 'perf',
        runner: {
          image: 'grafana/k6:latest',
          resources: {
            requests: { cpu: '250m', memory: '512Mi' },
            limits: { cpu: '1', memory: '1Gi' },
          },
        },
        env: { A: '1', B: '20', C: '30' },
      });

      // Verify immutability
      expect(base.runner.resources.requests.cpu).toBe('500m');
      expect(base.env).toEqual({ A: '1', B: '2' });
    });

    test('replaces arrays completely instead of concatenating', () => {
      const base = {
        k6: { args: ['--http-debug', '--no-usage-report'] },
        smart: { ignoreWarnings: ['W1', 'W2'] },
      };
      const override = {
        k6: { args: ['--paused'] },
        smart: { ignoreWarnings: [] },
      };

      const merged = deepMergeConfig(base, override);
      expect(merged).toEqual({
        k6: { args: ['--paused'] },
        smart: { ignoreWarnings: [] },
      });
    });

    test('deletes inherited keys when override value is null', () => {
      const base = {
        context: 'prod-cluster',
        env: {
          BASE_URL: 'https://prod.example.com',
          LEGACY_FLAG: '1',
        },
        output: {
          prometheus: { serverUrl: 'http://prom/write' },
          dashboardUrlTemplate: 'https://grafana/{{name}}',
        },
      };
      const override = {
        context: null,
        env: {
          LEGACY_FLAG: null,
          NEW_FLAG: 'true',
        },
        output: {
          prometheus: null,
        },
        nonExistent: null,
      };

      const merged = deepMergeConfig(base, override);
      expect(merged).toEqual({
        env: {
          BASE_URL: 'https://prod.example.com',
          NEW_FLAG: 'true',
        },
        output: {
          dashboardUrlTemplate: 'https://grafana/{{name}}',
        },
      });
      expect('context' in merged).toBe(false);
      expect('nonExistent' in merged).toBe(false);
    });

    test('ignores undefined values in override', () => {
      const merged = deepMergeConfig({ namespace: 'perf' }, { namespace: undefined });
      expect(merged).toEqual({ namespace: 'perf' });
    });
  });

  describe('interpolateEnvVars (§6.1)', () => {
    test('interpolates ${VAR}, ${VAR:-default}, and preserves escaped \\${VAR}', () => {
      const input = {
        namespace: '${TARGET_NS}',
        url: 'https://${HOST:-staging.example.com}:${PORT:-8443}/api',
        emptyFallback: '${UNSET_EMPTY:-}',
        literal: 'keep \\${NOT_EXPANDED} and \\${ALSO_LITERAL:-def} with ${TARGET_NS}',
        nested: ['${TARGET_NS}', { key: '${EMPTY_SET:-fallback}' }],
        untouchedNum: 42,
        untouchedBool: true,
      };

      const res = interpolateEnvVars(input, {
        TARGET_NS: 'perf-ci',
        PORT: '443',
        EMPTY_SET: '',
      });

      expect(res).toEqual({
        namespace: 'perf-ci',
        url: 'https://staging.example.com:443/api',
        emptyFallback: '',
        literal: 'keep ${NOT_EXPANDED} and ${ALSO_LITERAL:-def} with perf-ci',
        nested: ['perf-ci', { key: 'fallback' }],
        untouchedNum: 42,
        untouchedBool: true,
      });
    });

    test('allows empty string value when variable is explicitly set without default', () => {
      const res = interpolateEnvVars({ val: '${EMPTY_VAR}' }, { EMPTY_VAR: '' });
      expect(res).toEqual({ val: '' });
    });

    test('throws ConfigError naming the missing variable and path', () => {
      expect(() =>
        interpolateEnvVars(
          { output: { prometheus: { serverUrl: 'http://${PROM_HOST}/write' } } },
          {},
        ),
      ).toThrow(ConfigError);

      try {
        interpolateEnvVars({ env: { TOKEN: '${SECRET_TOKEN}' } }, {});
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as ConfigError).message).toContain('SECRET_TOKEN');
        expect((err as ConfigError).message).toContain('env.TOKEN');
      }
    });
  });
});
