import type { Command } from 'commander';
import { ConfigError, ExitCode, RunExecutionError } from '../../core/errors';
import { detectClusterCapabilities } from '../../core/k8s/capabilities';
import type { K8sClient } from '../../core/k8s/client';
import { K6_CRD_NAME, type ClusterCapabilities } from '../../core/k8s/types';
import { getK6Version } from '../../core/script/exec';
import { bold, cyan, dim, green, red, yellow } from '../../ui/colors';
import { isStructuredOutput, printStructured } from '../../ui/output';
import { renderTable } from '../../ui/table';
import {
  extractGlobalFlags,
  initRuntimeContext,
  type ProgramDependencies,
  type RuntimeContext,
} from '../context';

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheckItem {
  category: string;
  name: string;
  status: CheckStatus;
  required: boolean;
  detail: string;
  fallback?: string;
}

export interface ParsedImageTag {
  image: string;
  tag: string | null;
  semver?: { major: number; minor: number; patch?: number; raw: string };
  isLatest: boolean;
}

export function parseRunnerImageTag(image: string): ParsedImageTag {
  const withoutDigest = image.split('@')[0];
  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  const tag = lastColon > lastSlash ? withoutDigest.slice(lastColon + 1).trim() : null;

  if (!tag || tag.toLowerCase() === 'latest') {
    return { image, tag, isLatest: true };
  }

  const semverMatch = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(tag);
  if (semverMatch) {
    return {
      image,
      tag,
      semver: {
        major: Number(semverMatch[1]),
        minor: Number(semverMatch[2]),
        patch: semverMatch[3] !== undefined ? Number(semverMatch[3]) : undefined,
        raw: semverMatch[0].replace(/^v/, ''),
      },
      isLatest: false,
    };
  }

  return { image, tag, isLatest: false };
}

export function buildMinimalRbacYaml(namespace: string): string {
  return `apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: k6ctl-runner
  namespace: ${namespace}
rules:
  - apiGroups: ["k6.io"]
    resources: ["testruns"]
    verbs: ["create", "get", "list", "watch", "patch", "delete"]
  - apiGroups: [""]
    resources: ["configmaps", "secrets", "persistentvolumeclaims", "pods"]
    verbs: ["create", "get", "list", "patch", "delete"]
  - apiGroups: [""]
    resources: ["pods/log", "events", "resourcequotas", "limitranges"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods/proxy"]
    verbs: ["get", "create"]
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["list", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: k6ctl-runner-binding
  namespace: ${namespace}
subjects:
  - kind: User # or ServiceAccount
    name: <your-user-or-sa>
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: k6ctl-runner`;
}

async function probeClusterConnectivity(
  client: K8sClient,
  namespace: string,
): Promise<{ connected: boolean; error?: string }> {
  try {
    await client.authApi.createSelfSubjectAccessReview({
      body: {
        apiVersion: 'authorization.k8s.io/v1',
        kind: 'SelfSubjectAccessReview',
        spec: {
          resourceAttributes: {
            group: '',
            resource: 'pods',
            verb: 'list',
            namespace,
          },
        },
      },
    });
    return { connected: true };
  } catch (err) {
    // Fallback check in case SSAR is restricted but cluster is reachable
    try {
      await client.listTestRuns(namespace, undefined, { limit: 1 });
      return { connected: true };
    } catch (fallbackErr) {
      const msg =
        err instanceof Error
          ? err.message
          : fallbackErr instanceof Error
            ? fallbackErr.message
            : String(err);
      return { connected: false, error: msg };
    }
  }
}

function statusBadge(status: CheckStatus): string {
  if (status === 'ok') return green('✔');
  if (status === 'warn') return yellow('⚠');
  return red('✖');
}

export function registerDoctorCommand(program: Command, deps: ProgramDependencies = {}): void {
  program
    .command('doctor')
    .description('Verify local k6 binary, config, kubeconfig, k6-operator CRD, and RBAC capabilities')
    .helpGroup('Setup & Diagnostics:')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const checks: DoctorCheckItem[] = [];

      let ctx: RuntimeContext;
      let configErrorMsg: string | undefined;

      try {
        ctx = initRuntimeContext(globals, deps);
      } catch (err) {
        if (err instanceof ConfigError) {
          configErrorMsg = err.message;
          ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
        } else {
          throw err;
        }
      }

      const { config, loadedConfig } = ctx;
      const namespace = config.namespace;

      // 1. Local k6 binary
      let localK6Version: string | undefined;
      try {
        localK6Version = await getK6Version(config.k6.binary);
        checks.push({
          category: 'local',
          name: `k6 binary (${config.k6.binary})`,
          status: 'ok',
          required: true,
          detail: `v${localK6Version}`,
        });
      } catch (err) {
        checks.push({
          category: 'local',
          name: `k6 binary (${config.k6.binary})`,
          status: 'fail',
          required: true,
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      // 2. runner.image version compatibility (fix B16)
      const imageInfo = parseRunnerImageTag(config.runner.image);
      if (imageInfo.isLatest) {
        checks.push({
          category: 'local',
          name: 'runner.image compatibility',
          status: 'warn',
          required: false,
          detail: `"${config.runner.image}" uses mutable tag ":latest"`,
          fallback: 'Pin a semver tag matching local k6 to avoid archive format mismatches.',
        });
      } else if (imageInfo.semver && localK6Version) {
        const localMajor = Number(localK6Version.split('.')[0]);
        if (Number.isFinite(localMajor) && imageInfo.semver.major !== localMajor) {
          checks.push({
            category: 'local',
            name: 'runner.image compatibility',
            status: 'warn',
            required: false,
            detail: `Major version mismatch: local k6 v${localK6Version} vs runner.image "${config.runner.image}" (v${imageInfo.semver.raw})`,
            fallback:
              'Align k6.binary and runner.image major versions to avoid k6 archive incompatibilities.',
          });
        } else {
          checks.push({
            category: 'local',
            name: 'runner.image compatibility',
            status: 'ok',
            required: false,
            detail: `runner.image "${config.runner.image}" compatible with local k6 v${localK6Version}`,
          });
        }
      } else if (!imageInfo.semver) {
        checks.push({
          category: 'local',
          name: 'runner.image compatibility',
          status: 'warn',
          required: false,
          detail: `Non-semver tag "${imageInfo.tag}" in "${config.runner.image}"`,
          fallback: 'Cannot auto-verify k6 version parity; ensure image matches local k6/xk6 binary.',
        });
      } else {
        checks.push({
          category: 'local',
          name: 'runner.image compatibility',
          status: 'ok',
          required: false,
          detail: `runner.image "${config.runner.image}" (v${imageInfo.semver.raw})`,
        });
      }

      // 3. Configuration loaded
      if (configErrorMsg) {
        checks.push({
          category: 'config',
          name: 'configuration',
          status: 'fail',
          required: true,
          detail: configErrorMsg,
        });
      } else {
        const profilesLabel =
          loadedConfig.activeProfiles.length > 0
            ? loadedConfig.activeProfiles.join(', ')
            : 'none';
        checks.push({
          category: 'config',
          name: 'configuration',
          status: 'ok',
          required: true,
          detail: `${loadedConfig.configPath ?? 'defaults (no k6ctl.yaml)'} · namespace=${namespace} · profiles=${profilesLabel} · user=${loadedConfig.user}`,
        });
      }

      // 4. Kubeconfig & Cluster connectivity
      let client: K8sClient | undefined;
      let clusterContext: string | undefined;
      let clusterServer: string | undefined;
      let connected = false;
      let capabilities: ClusterCapabilities | undefined;

      try {
        client = ctx.createK8sClient();
        clusterContext = client.getCurrentContext();
        clusterServer = client.getClusterServer();

        if (!clusterServer) {
          checks.push({
            category: 'cluster',
            name: 'kubeconfig & connectivity',
            status: 'fail',
            required: true,
            detail: `No cluster server configured for context "${clusterContext}"`,
          });
        } else {
          const probe = await probeClusterConnectivity(client, namespace);
          connected = probe.connected;
          if (connected) {
            checks.push({
              category: 'cluster',
              name: 'kubeconfig & connectivity',
              status: 'ok',
              required: true,
              detail: `context=${clusterContext} · server=${clusterServer}`,
            });
          } else {
            checks.push({
              category: 'cluster',
              name: 'kubeconfig & connectivity',
              status: 'fail',
              required: true,
              detail: `Cannot reach cluster (${clusterServer}): ${probe.error ?? 'connection failed'}`,
            });
          }
        }
      } catch (err) {
        checks.push({
          category: 'cluster',
          name: 'kubeconfig & connectivity',
          status: 'fail',
          required: true,
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      let missingRequiredRbac = false;

      // 5 & 6. Operator CRD & RBAC capabilities
      if (connected && client) {
        capabilities = await detectClusterCapabilities(client, namespace, {
          probeMetricsServer: true,
          bypassCache: true,
        });

        const effectiveArgsMode =
          config.operator.argsMode === 'args' ||
          (config.operator.argsMode === 'auto' && capabilities.supportsSpecArgs)
            ? 'spec.args (array)'
            : 'spec.arguments (string)';

        if (capabilities.crdInstalled) {
          const initSupport = capabilities.supportsDisableInitializer
            ? 'supported'
            : 'not supported';
          checks.push({
            category: 'operator',
            name: `CRD ${K6_CRD_NAME}`,
            status: 'ok',
            required: true,
            detail: `installed · mode=${effectiveArgsMode} (config=${config.operator.argsMode}) · spec.initializer.disabled=${initSupport}`,
          });
        } else {
          checks.push({
            category: 'operator',
            name: `CRD ${K6_CRD_NAME}`,
            status: 'fail',
            required: true,
            detail: `CRD "${K6_CRD_NAME}" not found or inaccessible in cluster`,
          });
        }

        // Required RBAC checks
        const requiredRbac: Array<{ name: string; allowed: boolean; resource: string }> = [
          { name: 'RBAC TestRuns', allowed: capabilities.canManageTestRuns, resource: 'k6.io/testruns' },
          { name: 'RBAC ConfigMaps', allowed: capabilities.canManageConfigMaps, resource: 'configmaps' },
          { name: 'RBAC Pods', allowed: capabilities.canManagePods, resource: 'pods' },
        ];

        for (const item of requiredRbac) {
          if (!item.allowed) {
            missingRequiredRbac = true;
          }
          checks.push({
            category: 'rbac',
            name: item.name,
            status: item.allowed ? 'ok' : 'fail',
            required: true,
            detail: item.allowed
              ? `allowed (${item.resource} in namespace "${namespace}")`
              : `missing required permissions on ${item.resource} in namespace "${namespace}"`,
          });
        }

        // Optional RBAC & cluster capabilities
        const optionalChecks: Array<{
          name: string;
          allowed: boolean;
          okDetail: string;
          warnDetail: string;
          fallback: string;
        }> = [
          {
            name: 'RBAC Secrets',
            allowed: capabilities.canManageSecrets,
            okDetail: 'allowed (--env-secret supported)',
            warnDetail: 'missing permissions on secrets',
            fallback: 'k6ctl will pass literal env vars directly in TestRun spec (no --env-secret).',
          },
          {
            name: 'RBAC PVCs',
            allowed: capabilities.canManagePVCs,
            okDetail: 'allowed (large archives > 700 KB supported)',
            warnDetail: 'missing permissions on persistentvolumeclaims',
            fallback: 'Only ConfigMap storage (<= 700 KB) or local/existing-pvc will work.',
          },
          {
            name: 'RBAC Pod Logs',
            allowed: capabilities.canReadPodsLogs,
            okDetail: 'allowed (logs & K6CTL_SUMMARY extraction)',
            warnDetail: 'missing pods/log get permission',
            fallback: 'k6ctl logs and K6CTL_SUMMARY efficiency/calibration metrics will be unavailable.',
          },
          {
            name: 'RBAC Jobs',
            allowed: capabilities.canDeleteJobs,
            okDetail: 'allowed (stop --force & Job exit code fallback)',
            warnDetail: 'missing batch/jobs list/delete permission',
            fallback: 'Forced stop and GC-pod exit code fallback will be unavailable.',
          },
          {
            name: 'RBAC Events',
            allowed: capabilities.canReadEvents,
            okDetail: 'allowed (Warning events & FailedScheduling detection)',
            warnDetail: 'missing events list permission',
            fallback: 'k6ctl will rely solely on pod status conditions.',
          },
          {
            name: 'RBAC pods/proxy',
            allowed: capabilities.canProxyPods,
            okDetail: 'allowed (graceful stop & live VUs)',
            warnDetail: 'missing pods/proxy get/create permission',
            fallback: 'k6ctl stop will fall back to forced Job deletion; live VUs disabled.',
          },
          {
            name: 'RBAC nodes + pods -A',
            allowed: capabilities.canListNodes && capabilities.canListAllPods,
            okDetail: 'allowed (node-level bin packing capacity check)',
            warnDetail: `missing ${!capabilities.canListNodes ? 'list nodes' : ''}${!capabilities.canListNodes && !capabilities.canListAllPods ? ' and ' : ''}${!capabilities.canListAllPods ? 'list pods -A' : ''}`,
            fallback: 'Capacity check will degrade to ResourceQuota/LimitRange or post-deploy events.',
          },
          {
            name: 'RBAC Quota / LimitRange',
            allowed: capabilities.canReadResourceQuotas && capabilities.canReadLimitRanges,
            okDetail: 'allowed (namespace quota & limit validation)',
            warnDetail: 'missing resourcequotas or limitranges list permission',
            fallback: 'Namespace quota pre-checks skipped; FailedScheduling monitored post-deploy.',
          },
          {
            name: 'metrics-server',
            allowed: capabilities.metricsServerAvailable,
            okDetail: 'available (CPU/RAM sizing & efficiency)',
            warnDetail: capabilities.canReadPodMetrics
              ? 'RBAC allowed, but metrics-server did not respond'
              : 'unavailable or missing metrics.k8s.io permission',
            fallback: 'k6ctl auto will use configured auto.memoryPerVU and skip pod CPU/RAM utilization.',
          },
        ];

        for (const opt of optionalChecks) {
          checks.push({
            category: 'capabilities',
            name: opt.name,
            status: opt.allowed ? 'ok' : 'warn',
            required: false,
            detail: opt.allowed ? opt.okDetail : opt.warnDetail,
            ...(opt.allowed ? {} : { fallback: opt.fallback }),
          });
        }
      }

      const hasFailure = checks.some((c) => c.status === 'fail');
      const warningCount = checks.filter((c) => c.status === 'warn').length;
      const rbacYaml = missingRequiredRbac ? buildMinimalRbacYaml(namespace) : undefined;

      const reportPayload = {
        ok: !hasFailure,
        namespace,
        context: clusterContext ?? config.context ?? null,
        server: clusterServer ?? null,
        configPath: loadedConfig.configPath ?? null,
        activeProfiles: loadedConfig.activeProfiles,
        user: loadedConfig.user,
        k6Version: localK6Version ?? null,
        runnerImage: config.runner.image,
        capabilities: capabilities ?? null,
        checks,
        ...(rbacYaml ? { suggestedRbacYaml: rbacYaml } : {}),
      };

      if (isStructuredOutput(ctx.output)) {
        printStructured(reportPayload, ctx.output, ctx.stdout);
      } else {
        ctx.stdout.write(`${bold('k6ctl doctor')} ${dim(`(v${ctx.version}, namespace: ${namespace})`)}\n\n`);

        const rows = checks.map((c) => [
          statusBadge(c.status),
          c.name,
          c.detail + (c.fallback ? ` ${dim(`→ ${c.fallback}`)}` : ''),
        ]);
        ctx.stdout.write(`${renderTable(['', 'CHECK', 'DETAIL'], rows)}\n`);

        if (rbacYaml) {
          ctx.stdout.write(
            `\n${bold('Minimal RBAC Role example (§15)')} ${cyan(`(namespace: ${namespace})`)}\n\n${rbacYaml}\n`,
          );
        }

        ctx.stdout.write('\n');
        if (hasFailure) {
          ctx.stdout.write(
            `${red('✖')} Doctor found blocking issue(s). Resolve the failed checks above before running tests.\n`,
          );
        } else if (warningCount > 0) {
          ctx.stdout.write(
            `${green('✔')} Core requirements satisfied with ${warningCount} optional capability warning(s).\n`,
          );
        } else {
          ctx.stdout.write(`${green('✔')} All checks passed.\n`);
        }
      }

      if (hasFailure) {
        throw new RunExecutionError('k6ctl doctor detected blocking issues.', ExitCode.ERROR, {
          alreadyReported: true,
        });
      }
    });
}
