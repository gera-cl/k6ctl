import { describe, expect, jest, test } from '@jest/globals';
import type * as k8s from '@kubernetes/client-node';

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn(),
  Watch: jest.fn(),
}));

import { watchWithReconnect, type WatchLike } from '../../../src/core/k8s/watch';

interface FakeItem {
  metadata: {
    name: string;
    resourceVersion?: string;
  };
  stage?: string;
}

describe('k8s watchWithReconnect (§8.1)', () => {
  const dummyKc = {} as k8s.KubeConfig;

  test('tracks resourceVersion and reconnects after normal server-side stream close', async () => {
    const abortController = new AbortController();
    const seenParams: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; obj: FakeItem }> = [];
    let attempt = 0;

    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async (_path, queryParams, callback, done) => {
        seenParams.push({ ...queryParams });
        attempt++;
        const ctrl = new AbortController();

        if (attempt === 1) {
          queueMicrotask(() => {
            callback('ADDED', { metadata: { name: 'run-1', resourceVersion: '101' }, stage: 'created' });
            callback('MODIFIED', { metadata: { name: 'run-1', resourceVersion: '102' }, stage: 'started' });
            // Simulate API server watch timeout closing cleanly
            done(null);
          });
        } else {
          queueMicrotask(() => {
            callback('MODIFIED', { metadata: { name: 'run-1', resourceVersion: '103' }, stage: 'finished' });
            abortController.abort();
          });
        }

        return ctrl;
      }),
    };

    await watchWithReconnect<FakeItem>(
      dummyKc,
      '/apis/k6.io/v1alpha1/namespaces/perf/testruns',
      { fieldSelector: 'metadata.name=run-1' },
      {
        onEvent(type, obj) {
          events.push({ type, obj });
        },
      },
      abortController.signal,
      {
        initialBackoffMs: 5,
        maxBackoffMs: 20,
        watchFactory: () => fakeWatch,
      },
    );

    expect(attempt).toBe(2);
    expect(seenParams[0]).toEqual({ fieldSelector: 'metadata.name=run-1' });
    // Second watch attempt passes updated resourceVersion from last event
    expect(seenParams[1]).toEqual({
      fieldSelector: 'metadata.name=run-1',
      resourceVersion: '102',
    });
    expect(events.map((e) => `${e.type}:${e.obj.stage}`)).toEqual([
      'ADDED:created',
      'MODIFIED:started',
      'MODIFIED:finished',
    ]);
  });

  test('triggers onRelist on HTTP 410 Gone and restarts watch with new resourceVersion', async () => {
    const abortController = new AbortController();
    const seenParams: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; obj: FakeItem }> = [];
    let attempt = 0;

    const onRelist = jest.fn(async () => ({
      items: [{ metadata: { name: 'run-1', resourceVersion: '500' }, stage: 'started' }],
      resourceVersion: '500',
    }));

    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async (_path, queryParams, callback, done) => {
        seenParams.push({ ...queryParams });
        attempt++;
        const ctrl = new AbortController();

        if (attempt === 1) {
          queueMicrotask(() => {
            const err = Object.assign(new Error('Gone'), { statusCode: 410 });
            done(err);
          });
        } else {
          queueMicrotask(() => {
            callback('MODIFIED', { metadata: { name: 'run-1', resourceVersion: '501' }, stage: 'finished' });
            abortController.abort();
          });
        }

        return ctrl;
      }),
    };

    await watchWithReconnect<FakeItem>(
      dummyKc,
      '/apis/k6.io/v1alpha1/namespaces/perf/testruns',
      { resourceVersion: '10' },
      {
        onEvent(type, obj) {
          events.push({ type, obj });
        },
        onRelist,
      },
      abortController.signal,
      {
        initialBackoffMs: 5,
        maxBackoffMs: 20,
        watchFactory: () => fakeWatch,
      },
    );

    expect(onRelist).toHaveBeenCalledTimes(1);
    expect(seenParams[0].resourceVersion).toBe('10');
    expect(seenParams[1].resourceVersion).toBe('500');
    expect(events.map((e) => e.obj.stage)).toEqual(['started', 'finished']);
  });

  test('triggers onRelist on K8s watch ERROR event with code 410 (Expired)', async () => {
    const abortController = new AbortController();
    const seenParams: Array<Record<string, unknown>> = [];
    const onError = jest.fn();
    let attempt = 0;

    const onRelist = jest.fn(async () => ({
      items: [],
      resourceVersion: '900',
    }));

    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async (_path, queryParams, callback) => {
        seenParams.push({ ...queryParams });
        attempt++;
        const ctrl = new AbortController();

        if (attempt === 1) {
          queueMicrotask(() => {
            callback('ERROR', {
              kind: 'Status',
              status: 'Failure',
              code: 410,
              reason: 'Expired',
              message: 'too old resource version',
            });
          });
        } else {
          queueMicrotask(() => {
            abortController.abort();
          });
        }

        return ctrl;
      }),
    };

    await watchWithReconnect<FakeItem>(
      dummyKc,
      '/api/v1/namespaces/perf/pods',
      { resourceVersion: '50' },
      {
        onEvent: jest.fn(),
        onError,
        onRelist,
      },
      abortController.signal,
      {
        initialBackoffMs: 5,
        maxBackoffMs: 20,
        watchFactory: () => fakeWatch,
      },
    );

    expect(onRelist).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(seenParams[1].resourceVersion).toBe('900');
  });

  test('cancels cleanly via AbortSignal during active stream without calling onError', async () => {
    const abortController = new AbortController();
    const onError = jest.fn();
    let innerAborted = false;

    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async (_path, _queryParams, _callback, done) => {
        const ctrl = new AbortController();
        ctrl.signal.addEventListener('abort', () => {
          innerAborted = true;
          done(new Error('Aborted'));
        });
        setTimeout(() => abortController.abort(), 15);
        return ctrl;
      }),
    };

    await watchWithReconnect<FakeItem>(
      dummyKc,
      '/api/v1/namespaces/perf/pods',
      {},
      {
        onEvent: jest.fn(),
        onError,
      },
      abortController.signal,
      {
        initialBackoffMs: 5000,
        maxBackoffMs: 10000,
        watchFactory: () => fakeWatch,
      },
    );

    expect(innerAborted).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  test('cancels cleanly during exponential backoff sleep after transient error', async () => {
    const abortController = new AbortController();
    const onError = jest.fn();

    const fakeWatch: WatchLike = {
      watch: jest.fn<WatchLike['watch']>(async (_path, _queryParams, _callback, done) => {
        const ctrl = new AbortController();
        queueMicrotask(() => {
          done(new Error('ECONNRESET'));
          setTimeout(() => abortController.abort(), 15);
        });
        return ctrl;
      }),
    };

    const start = Date.now();
    await watchWithReconnect<FakeItem>(
      dummyKc,
      '/api/v1/namespaces/perf/pods',
      {},
      {
        onEvent: jest.fn(),
        onError,
      },
      abortController.signal,
      {
        initialBackoffMs: 10_000,
        maxBackoffMs: 10_000,
        watchFactory: () => fakeWatch,
      },
    );

    // Exited promptly rather than waiting 10s backoff
    expect(Date.now() - start).toBeLessThan(1000);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
