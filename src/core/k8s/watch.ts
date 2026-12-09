import * as k8s from '@kubernetes/client-node';
import { logger } from '../../ui/logger';
import { isGoneError } from './client';

export type WatchEventType = 'ADDED' | 'MODIFIED' | 'DELETED' | 'BOOKMARK' | string;

export interface WatchRelistResult<T> {
  items: T[];
  resourceVersion?: string;
}

export interface WatchHandlers<T> {
  onEvent: (type: WatchEventType, obj: T) => void;
  onError?: (err: unknown) => void;
  onRelist?: () => Promise<WatchRelistResult<T>>;
}

export interface WatchLike {
  watch(
    path: string,
    queryParams: Record<string, string | number | boolean | undefined>,
    callback: (phase: string, apiObj: unknown, watchObj?: unknown) => void,
    done: (err: unknown) => void,
  ): Promise<AbortController>;
}

export interface WatchReconnectOptions {
  /** Initial reconnect delay in ms (default: 1000). */
  initialBackoffMs?: number;
  /** Maximum reconnect delay in ms (default: 10000). */
  maxBackoffMs?: number;
  /** Custom Watch factory (primarily for unit tests). */
  watchFactory?: (kc: k8s.KubeConfig) => WatchLike;
}

interface WatchErrorStatus {
  kind?: string;
  status?: string;
  code?: number;
  reason?: string;
  message?: string;
}

function isExpiredErrorObject(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const status = obj as WatchErrorStatus;
  return status.code === 410 || status.reason === 'Expired';
}

function extractResourceVersion(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const meta = (obj as { metadata?: { resourceVersion?: unknown } }).metadata;
  if (meta && typeof meta.resourceVersion === 'string' && meta.resourceVersion.length > 0) {
    return meta.resourceVersion;
  }
  return undefined;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Watches a Kubernetes resource endpoint with automatic reconnection, exponential backoff (1s..10s),
 * `resourceVersion` tracking, and `410 Gone` re-list recovery (§8.1).
 *
 * Resolves cleanly once `signal` is aborted, without leaking timers or event listeners.
 */
export async function watchWithReconnect<T>(
  kc: k8s.KubeConfig,
  path: string,
  queryParams: Record<string, string | number | boolean | undefined>,
  handlers: WatchHandlers<T>,
  signal: AbortSignal,
  options: WatchReconnectOptions = {},
): Promise<void> {
  if (signal.aborted) {
    return;
  }

  const initialBackoffMs = options.initialBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 10_000;
  const watcher: WatchLike = options.watchFactory ? options.watchFactory(kc) : new k8s.Watch(kc);

  let currentResourceVersion: string | undefined =
    typeof queryParams.resourceVersion === 'string' && queryParams.resourceVersion.length > 0
      ? queryParams.resourceVersion
      : undefined;
  let backoffMs = initialBackoffMs;

  while (!signal.aborted) {
    let needsRelist = false;
    let receivedEvent = false;
    let attemptError: unknown = null;
    let activeController: AbortController | undefined;

    const params: Record<string, string | number | boolean | undefined> = {
      ...queryParams,
      ...(currentResourceVersion !== undefined
        ? { resourceVersion: currentResourceVersion }
        : { resourceVersion: undefined }),
    };
    if (params.resourceVersion === undefined) {
      delete params.resourceVersion;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      };

      const onAbort = (): void => {
        try {
          activeController?.abort();
        } catch {
          // ignore abort errors
        }
        finish();
      };

      signal.addEventListener('abort', onAbort, { once: true });

      const onEventCallback = (phase: string, apiObj: unknown): void => {
        if (signal.aborted) return;

        if (phase === 'ERROR') {
          if (isExpiredErrorObject(apiObj)) {
            needsRelist = true;
            try {
              activeController?.abort();
            } catch {
              // ignore
            }
            finish();
            return;
          }
          handlers.onError?.(apiObj);
          return;
        }

        const rv = extractResourceVersion(apiObj);
        if (rv) {
          currentResourceVersion = rv;
        }

        receivedEvent = true;
        backoffMs = initialBackoffMs;

        if (phase !== 'BOOKMARK') {
          handlers.onEvent(phase, apiObj as T);
        }
      };

      const onDoneCallback = (err: unknown): void => {
        if (signal.aborted) {
          finish();
          return;
        }
        if (err) {
          if (isGoneError(err) || isExpiredErrorObject(err)) {
            needsRelist = true;
          } else {
            attemptError = err;
          }
        }
        finish();
      };

      watcher
        .watch(path, params, onEventCallback, onDoneCallback)
        .then((controller) => {
          activeController = controller;
          if (signal.aborted || needsRelist) {
            try {
              controller.abort();
            } catch {
              // ignore
            }
          }
        })
        .catch((err) => {
          onDoneCallback(err);
        });
    });

    if (signal.aborted) {
      break;
    }

    if (needsRelist) {
      logger.debug(`Watch 410 Gone on "${path}"; triggering re-list.`);
      currentResourceVersion = undefined;
      backoffMs = initialBackoffMs;

      if (handlers.onRelist) {
        try {
          const relist = await handlers.onRelist();
          if (signal.aborted) break;
          currentResourceVersion = relist.resourceVersion;
          for (const item of relist.items) {
            if (signal.aborted) break;
            handlers.onEvent('MODIFIED', item);
          }
        } catch (relistErr) {
          if (signal.aborted) break;
          handlers.onError?.(relistErr);
          await abortableSleep(backoffMs, signal);
          backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
        }
      }
      continue;
    }

    if (attemptError !== null) {
      handlers.onError?.(attemptError);
      await abortableSleep(backoffMs, signal);
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
      continue;
    }

    // Normal server-side close (e.g., watch timeout): reconnect using backoff
    const delay = receivedEvent ? initialBackoffMs : backoffMs;
    await abortableSleep(delay, signal);
    backoffMs = receivedEvent ? initialBackoffMs : Math.min(maxBackoffMs, backoffMs * 2);
  }
}
