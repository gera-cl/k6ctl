import http from 'node:http';
import https from 'node:https';
import type * as k8s from '@kubernetes/client-node';
import { logger } from '../../ui/logger';
import type { K6RestStatus } from './types';

const K6_REST_API_PORT = 6565;

interface ProxyResponse {
  statusCode: number;
  body: string;
}

export function buildPodProxyStatusPath(namespace: string, podName: string): string {
  return `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}:${K6_REST_API_PORT}/proxy/v1/status`;
}

async function sendPodProxyRequest(
  kc: k8s.KubeConfig,
  method: 'GET' | 'PATCH',
  pathSuffix: string,
  timeoutMs: number,
  body?: string,
): Promise<ProxyResponse | null> {
  const cluster = kc.getCurrentCluster();
  if (!cluster?.server) {
    logger.debug('pods/proxy skipped: no active cluster server in kubeconfig');
    return null;
  }

  let targetUrl: URL;
  try {
    const baseUrl = new URL(cluster.server);
    const basePath = baseUrl.pathname.endsWith('/')
      ? baseUrl.pathname.slice(0, -1)
      : baseUrl.pathname;
    targetUrl = new URL(`${basePath}${pathSuffix}`, baseUrl.origin);
  } catch (err) {
    logger.debug(`pods/proxy invalid cluster URL "${cluster.server}": ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  const headers: Record<string, string | number> = {
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body, 'utf8');
  }

  const reqOpts: https.RequestOptions = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
    path: `${targetUrl.pathname}${targetUrl.search}`,
    method,
    timeout: timeoutMs,
    headers,
  };

  try {
    await kc.applyToHTTPSOptions(reqOpts);
  } catch (err) {
    logger.debug(
      `pods/proxy failed to apply kubeconfig auth/TLS options: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  const transport = targetUrl.protocol === 'http:' ? http : https;

  return await new Promise<ProxyResponse | null>((resolve) => {
    let settled = false;
    const finish = (value: ProxyResponse | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = transport.request(reqOpts, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      res.on('end', () => {
        finish({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', (err) => {
        logger.debug(`pods/proxy response error (${method} ${pathSuffix}): ${err.message}`);
        finish(null);
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      logger.debug(`pods/proxy request error (${method} ${pathSuffix}): ${err.message}`);
      finish(null);
    });

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Queries a running k6 runner pod's REST API (`/v1/status` on port 6565) via Kubernetes `pods/proxy` (§8.1).
 * Returns `null` if the pod is unreachable, unauthorized, or returns an unexpected payload.
 */
export async function getRunnerStatus(
  kc: k8s.KubeConfig,
  namespace: string,
  podName: string,
  timeoutMs = 4000,
): Promise<K6RestStatus | null> {
  const pathSuffix = buildPodProxyStatusPath(namespace, podName);
  const res = await sendPodProxyRequest(kc, 'GET', pathSuffix, timeoutMs);
  if (!res || res.statusCode < 200 || res.statusCode >= 300) {
    return null;
  }

  try {
    const parsed = JSON.parse(res.body) as {
      data?: {
        attributes?: Record<string, unknown>;
      };
    };
    const attrs = parsed?.data?.attributes;
    if (!attrs || typeof attrs !== 'object') {
      return null;
    }

    const vusRaw = attrs.vus;
    const vusMaxRaw = attrs['vus-max'] ?? attrs.vusMax;

    return {
      vus: typeof vusRaw === 'number' && Number.isFinite(vusRaw) ? vusRaw : 0,
      vusMax: typeof vusMaxRaw === 'number' && Number.isFinite(vusMaxRaw) ? vusMaxRaw : 0,
      running: Boolean(attrs.running),
      paused: Boolean(attrs.paused),
      stopped: Boolean(attrs.stopped),
      tainted: Boolean(attrs.tainted),
    };
  } catch (err) {
    logger.debug(
      `pods/proxy invalid JSON status from ${namespace}/${podName}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Sends a graceful stop (`PATCH /v1/status` with `stopped: true`) to a k6 runner pod via `pods/proxy` (§8.4).
 * Returns `true` when the runner accepts the stop request (HTTP 2xx), `false` otherwise.
 */
export async function stopRunnerGracefully(
  kc: k8s.KubeConfig,
  namespace: string,
  podName: string,
  timeoutMs = 5000,
): Promise<boolean> {
  const pathSuffix = buildPodProxyStatusPath(namespace, podName);
  const payload = JSON.stringify({
    data: {
      type: 'status',
      id: 'default',
      attributes: {
        stopped: true,
      },
    },
  });

  const res = await sendPodProxyRequest(kc, 'PATCH', pathSuffix, timeoutMs, payload);
  return Boolean(res && res.statusCode >= 200 && res.statusCode < 300);
}
