import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { UserAbortError, ValidationError } from '../../../src/core/errors';
import { LABEL_USER, type TestRunResource } from '../../../src/core/k8s/types';

const mockConfirmPrompt = jest.fn<
  (message: string, defaultVal?: boolean, yesFlag?: boolean) => Promise<boolean>
>();

jest.mock('../../../src/ui/prompts', () => {
  const actual = jest.requireActual('../../../src/ui/prompts') as Record<string, unknown>;
  return {
    ...actual,
    confirmPrompt: (...args: [string, boolean?, boolean?]) => mockConfirmPrompt(...args),
  };
});

import {
  confirmOtherUserRun,
  resolveTargetRun,
  type ResolveRunClient,
} from '../../../src/core/runs/resolve';

function makeRun(name: string, user?: string, createdAt?: string): TestRunResource {
  return {
    apiVersion: 'k6.io/v1alpha1',
    kind: 'TestRun',
    metadata: {
      name,
      namespace: 'perf',
      ...(createdAt ? { creationTimestamp: createdAt } : {}),
      labels: {
        ...(user ? { [LABEL_USER]: user } : {}),
      },
    },
    spec: {
      parallelism: 1,
      script: { configMap: { name: `${name}-script`, file: 'archive.tar' } },
    },
    status: { stage: 'started' },
  };
}

describe('runs resolveTargetRun & confirmOtherUserRun (§5.1, §7.3)', () => {
  beforeEach(() => {
    mockConfirmPrompt.mockReset();
  });

  test('resolves exact run name even when another run shares the same prefix', async () => {
    const client: ResolveRunClient = {
      listTestRuns: jest.fn<ResolveRunClient['listTestRuns']>(async () => [
        makeRun('checkout', 'alice', '2026-12-09T10:00:00Z'),
        makeRun('checkout-a1b2', 'alice', '2026-12-09T11:00:00Z'),
      ]),
    };

    const run = await resolveTargetRun(client, {
      runArg: 'checkout',
      namespace: 'perf',
      currentUser: 'alice',
    });

    expect(run.metadata.name).toBe('checkout');
  });

  test('resolves unique prefix match across namespace TestRuns', async () => {
    const client: ResolveRunClient = {
      listTestRuns: jest.fn<ResolveRunClient['listTestRuns']>(async () => [
        makeRun('checkout-a1b2', 'bob', '2026-12-09T10:00:00Z'),
        makeRun('browse-c3d4', 'alice', '2026-12-09T11:00:00Z'),
      ]),
    };

    const run = await resolveTargetRun(client, {
      runArg: 'check',
      namespace: 'perf',
      currentUser: 'alice',
    });

    expect(run.metadata.name).toBe('checkout-a1b2');
  });

  test('throws ValidationError listing ambiguous candidates when prefix matches multiple runs', async () => {
    const client: ResolveRunClient = {
      listTestRuns: jest.fn<ResolveRunClient['listTestRuns']>(async () => [
        makeRun('checkout-a1b2', 'alice'),
        makeRun('checkout-f9e8', 'bob'),
        makeRun('browse-1234', 'alice'),
      ]),
    };

    let caught: unknown;
    try {
      await resolveTargetRun(client, {
        runArg: 'checkout-',
        namespace: 'perf',
        currentUser: 'alice',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ValidationError);
    const vErr = caught as ValidationError;
    expect(vErr.message).toContain('checkout-a1b2');
    expect(vErr.message).toContain('checkout-f9e8');
    expect(vErr.details?.candidates).toEqual(['checkout-a1b2', 'checkout-f9e8']);
  });

  test('throws ValidationError when runArg matches 0 TestRuns', async () => {
    const client: ResolveRunClient = {
      listTestRuns: jest.fn<ResolveRunClient['listTestRuns']>(async () => [
        makeRun('browse-1234', 'alice'),
      ]),
    };

    await expect(
      resolveTargetRun(client, {
        runArg: 'nonexistent',
        namespace: 'perf',
        currentUser: 'alice',
      }),
    ).rejects.toThrow(ValidationError);
  });

  test('selects most recent own TestRun sorted by creationTimestamp descending when runArg is omitted', async () => {
    const listTestRuns = jest.fn<ResolveRunClient['listTestRuns']>(async () => [
      makeRun('checkout-old', 'alice', '2026-12-09T09:00:00Z'),
      makeRun('checkout-newest', 'alice', '2026-12-09T12:30:00Z'),
      makeRun('checkout-mid', 'alice', '2026-12-09T11:00:00Z'),
    ]);

    const run = await resolveTargetRun(
      { listTestRuns },
      { namespace: 'perf', currentUser: 'alice' },
    );

    expect(listTestRuns).toHaveBeenCalledWith('perf', `${LABEL_USER}=alice`);
    expect(run.metadata.name).toBe('checkout-newest');
  });

  test('throws clear ValidationError suggesting `k6ctl ls` when current user has no runs', async () => {
    const client: ResolveRunClient = {
      listTestRuns: jest.fn<ResolveRunClient['listTestRuns']>(async () => []),
    };

    let caught: unknown;
    try {
      await resolveTargetRun(client, { namespace: 'perf', currentUser: 'alice' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as ValidationError).hint).toContain('k6ctl ls');
  });

  test('confirmOtherUserRun skips prompt for own or unlabeled runs and prompts for other users', async () => {
    await confirmOtherUserRun(makeRun('r1', 'alice'), 'alice', 'stop', false);
    await confirmOtherUserRun(makeRun('r2', undefined), 'alice', 'stop', false);
    expect(mockConfirmPrompt).not.toHaveBeenCalled();

    // Respects --yes flag passed through to confirmPrompt
    mockConfirmPrompt.mockResolvedValueOnce(true);
    await confirmOtherUserRun(makeRun('r3', 'bob'), 'alice', 'stop', true);
    expect(mockConfirmPrompt).toHaveBeenCalledWith(
      expect.stringContaining('bob'),
      false,
      true,
    );

    // Aborts cleanly when user declines
    mockConfirmPrompt.mockResolvedValueOnce(false);
    await expect(
      confirmOtherUserRun(makeRun('r4', 'bob'), 'alice', 'delete', false),
    ).rejects.toThrow(UserAbortError);
  });
});
