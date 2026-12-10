import { describe, expect, test } from '@jest/globals';
import yaml from 'js-yaml';
import { ConfigError } from '../../../src/core/errors';
import { migrateV1Config } from '../../../src/core/config/migrate';
import { K6ctlConfigSchema } from '../../../src/core/config/schema';

describe('migrateV1Config (v1 -> v2)', () => {
  test('migrates a full v1 k6ctl.config.json to valid v2 YAML', () => {
    const v1 = {
      namespace: 'perf-team',
      parallelism: 4,
      arguments: ['--tag', 'env=staging'],
      cleanup: true,
      quiet: false,
      separate: true,
      runner: {
        image: 'grafana/k6:0.50.0',
        resources: {
          requests: { cpu: '500m', memory: '512Mi' },
          limits: { cpu: '2', memory: '2Gi' },
        },
      },
      prometheus: {
        serverUrl: 'http://prometheus:9090/api/v1/write',
        trendStats: ['avg', 'p(95)', 'p(99)'],
      },
      hooks: {
        preRun: [
          {
            name: 'build',
            command: 'npm run build',
            timeout: 120,
            continueOnError: false,
            workingDir: './scripts',
          },
        ],
      },
    };

    const result = migrateV1Config(v1);
    expect(result.warnings).toEqual([]);
    expect(result.notes.length).toBeGreaterThan(0);
    expect(result.notes.some((n) => n.includes('k6ctl auto run') && n.includes('auto:'))).toBe(true);

    const parsedYaml = yaml.load(result.yaml) as Record<string, unknown>;
    expect(parsedYaml).toEqual({
      namespace: 'perf-team',
      parallelism: 4,
      cleanupPolicy: 'always',
      k6: {
        args: ['--tag', 'env=staging'],
        quiet: false,
        separate: true,
      },
      runner: {
        image: 'grafana/k6:0.50.0',
        resources: {
          requests: { cpu: '500m', memory: '512Mi' },
          limits: { cpu: '2', memory: '2Gi' },
        },
      },
      output: {
        prometheus: {
          serverUrl: 'http://prometheus:9090/api/v1/write',
          trendStats: ['avg', 'p(95)', 'p(99)'],
        },
      },
      hooks: {
        preRun: [
          {
            name: 'build',
            command: 'npm run build',
            workingDir: './scripts',
            timeout: '120s',
            continueOnError: false,
          },
        ],
      },
    });

    // Result must pass v2 schema validation cleanly
    const validated = K6ctlConfigSchema.parse(parsedYaml);
    expect(validated.namespace).toBe('perf-team');
    expect(validated.cleanupPolicy).toBe('always');
    expect(validated.output.prometheus?.serverUrl).toBe('http://prometheus:9090/api/v1/write');
  });

  test('migrates cleanup: false to cleanupPolicy: never and warns on unknown keys', () => {
    const result = migrateV1Config({
      namespace: 'default',
      cleanup: false,
      legacyField: 'ignored',
    });

    expect(result.config.cleanupPolicy).toBe('never');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('legacyField');
  });

  test('throws ConfigError for non-object v1 inputs', () => {
    expect(() => migrateV1Config(null)).toThrow(ConfigError);
    expect(() => migrateV1Config(['not-an-object'])).toThrow(ConfigError);
    expect(() => migrateV1Config('raw')).toThrow(ConfigError);
  });
});
