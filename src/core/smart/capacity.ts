import type * as k8s from '@kubernetes/client-node';
import type { PhaseTimer } from '../../ui/timing';
import {
  formatBytesToK8sMemory,
  formatMillisToK8sCpu,
  parseK8sCpuToMillis,
  parseK8sMemoryToBytes,
} from '../units';
import {
  LABEL_USER,
  type ClusterCapabilities,
  type TestRunResource,
} from '../k8s/types';
import type { SmartPlan } from './types';

export const ACTIVE_PODS_FIELD_SELECTOR = 'status.phase!=Succeeded,status.phase!=Failed';

export type CapacityCheckMode = 'auto' | 'strict' | 'warn' | 'off';

export type CapacityEvaluationMethod =
  | 'nodes+quotas'
  | 'nodes'
  | 'quotas'
  | 'events-only'
  | 'skipped';

export interface CapacityRunnerSpec {
  resources?: {
    requests?: { cpu?: string | number; memory?: string | number };
    limits?: { cpu?: string | number; memory?: string | number };
  };
  nodeSelector?: Record<string, string>;
  tolerations?: Array<Record<string, unknown>>;
  affinity?: Record<string, unknown>;
  separate?: boolean;
}

export interface CapacityClientLike {
  listTestRuns(namespace?: string, labelSelector?: string): Promise<TestRunResource[]>;
  listNodes(): Promise<k8s.V1Node[]>;
  listAllPods(
    namespace?: string,
    labelSelector?: string,
    opts?: { fieldSelector?: string },
  ): Promise<k8s.V1Pod[]>;
  listResourceQuotas(namespace: string): Promise<k8s.V1ResourceQuota[]>;
  listLimitRanges(namespace: string): Promise<k8s.V1LimitRange[]>;
}

export interface CapacitySnapshot {
  existingRuns: TestRunResource[] | null;
  nodes: k8s.V1Node[] | null;
  allPods: k8s.V1Pod[] | null;
  quotas: k8s.V1ResourceQuota[] | null;
  limitRanges: k8s.V1LimitRange[] | null;
}

export interface FetchClusterCapacitySnapshotInput {
  namespace: string;
  capabilities: Partial<ClusterCapabilities>;
  client: CapacityClientLike;
  timer?: PhaseTimer;
}

export interface EvaluateClusterCapacityInput {
  plan: SmartPlan;
  runnerSpec: CapacityRunnerSpec;
  namespace: string;
  capabilities: Partial<ClusterCapabilities>;
  client: CapacityClientLike;
  capacityCheck: CapacityCheckMode;
  autoscaling: boolean;
  currentUser?: string;
  separate?: boolean;
  maxVUsPerPod?: number;
  prefetchedSnapshot?: CapacitySnapshot;
  timer?: PhaseTimer;
}

export interface NodeCapacitySummary {
  name: string;
  allocatableCpuMillis: number;
  allocatableMemoryBytes: number;
  allocatablePods: number;
  freeCpuMillis: number;
  freeMemoryBytes: number;
  freePods: number;
  maxNewPods: number;
  assignedPods: number;
}

export interface QuotaViolation {
  quotaName: string;
  resource: string;
  needed: string;
  available: string;
  message: string;
}

export interface LimitRangeViolation {
  limitRangeName: string;
  scope: string;
  resource: string;
  message: string;
}

export interface ActiveTestRunInfo {
  name: string;
  user: string;
  stage: string;
  parallelism: number;
  estimatedCpuMillis: number;
  estimatedMemoryBytes: number;
  isCurrentUser: boolean;
}

export interface CapacityAlternative {
  kind: 'reduce-tolerance' | 'larger-pods' | 'wait-active-runs';
  description: string;
  flagHint?: string;
  resultingPods?: number;
  suggestedTolerance?: number;
  suggestedMaxVUsPerPod?: number;
}

export interface CapacityEvaluationResult {
  method: CapacityEvaluationMethod;
  fits: boolean;
  shouldBlock: boolean;
  requestedPods: number;
  maxPodsFittable: number | null;
  singlePodFitsEligibleNode: boolean | null;
  podRequestCpuMillis: number;
  podRequestMemoryBytes: number;
  podLimitCpuMillis: number;
  podLimitMemoryBytes: number;
  eligibleNodeCount: number;
  totalNodeCount: number;
  nodeSummaries: NodeCapacitySummary[];
  quotaViolations: QuotaViolation[];
  limitRangeViolations: LimitRangeViolation[];
  activeTestRuns: ActiveTestRunInfo[];
  warnings: string[];
  reasons: string[];
  alternatives: CapacityAlternative[];
}

interface K8sTolerationLike {
  key?: string;
  operator?: string;
  value?: string;
  effect?: string;
}

interface NodeSelectorRequirementLike {
  key: string;
  operator: string;
  values?: string[];
}

interface NodeSelectorTermLike {
  matchExpressions?: NodeSelectorRequirementLike[];
  matchFields?: NodeSelectorRequirementLike[];
}

const TERMINATED_TESTRUN_STAGES = new Set(['finished', 'error']);
const BLOCKING_TAINT_EFFECTS = new Set(['NoSchedule', 'NoExecute']);

function safeParseCpuMillis(value: string | number | undefined): number {
  if (value === undefined || value === null || value === '') return 0;
  try {
    return parseK8sCpuToMillis(value);
  } catch {
    return 0;
  }
}

function safeParseMemoryBytes(value: string | number | undefined): number {
  if (value === undefined || value === null || value === '') return 0;
  try {
    return parseK8sMemoryToBytes(value);
  } catch {
    return 0;
  }
}

function resolvePodResourceFootprint(
  plan: SmartPlan,
  runnerSpec: CapacityRunnerSpec,
): {
  requestCpuMillis: number;
  requestMemoryBytes: number;
  limitCpuMillis: number;
  limitMemoryBytes: number;
} {
  const rawReqCpu = plan.podResources?.requests.cpu ?? runnerSpec.resources?.requests?.cpu;
  const rawReqMem = plan.podResources?.requests.memory ?? runnerSpec.resources?.requests?.memory;
  const rawLimCpu = plan.podResources?.limits.cpu ?? runnerSpec.resources?.limits?.cpu;
  const rawLimMem = plan.podResources?.limits.memory ?? runnerSpec.resources?.limits?.memory;

  const limitCpuMillis = safeParseCpuMillis(rawLimCpu);
  const limitMemoryBytes = safeParseMemoryBytes(rawLimMem);
  // Kubernetes defaults omitted requests to limits when limits are specified
  const requestCpuMillis = rawReqCpu !== undefined ? safeParseCpuMillis(rawReqCpu) : limitCpuMillis;
  const requestMemoryBytes =
    rawReqMem !== undefined ? safeParseMemoryBytes(rawReqMem) : limitMemoryBytes;

  return {
    requestCpuMillis,
    requestMemoryBytes,
    limitCpuMillis,
    limitMemoryBytes,
  };
}

/**
 * Checks whether a single node taint is tolerated by the runner's tolerations.
 */
export function toleratesTaint(
  taint: k8s.V1Taint,
  tolerations: ReadonlyArray<Record<string, unknown>>,
): boolean {
  const effect = taint.effect ?? '';
  if (!BLOCKING_TAINT_EFFECTS.has(effect)) {
    // PreferNoSchedule or empty effect never hard-block scheduling
    return true;
  }

  for (const rawTol of tolerations) {
    const tol = rawTol as K8sTolerationLike;
    if (tol.effect && tol.effect !== effect) {
      continue;
    }

    const operator = tol.operator ?? 'Equal';
    if (operator === 'Exists') {
      if (!tol.key || tol.key === taint.key) {
        return true;
      }
    } else {
      // Equal
      if (tol.key === taint.key && (tol.value ?? '') === (taint.value ?? '')) {
        return true;
      }
    }
  }

  return false;
}

function evaluateRequirement(
  req: NodeSelectorRequirementLike,
  lookup: Record<string, string>,
): boolean {
  const hasKey = Object.prototype.hasOwnProperty.call(lookup, req.key);
  const actual = lookup[req.key];
  const values = req.values ?? [];

  switch (req.operator) {
    case 'In':
      return hasKey && values.includes(actual);
    case 'NotIn':
      return !hasKey || !values.includes(actual);
    case 'Exists':
      return hasKey;
    case 'DoesNotExist':
      return !hasKey;
    case 'Gt': {
      if (!hasKey || values.length === 0) return false;
      const actualNum = Number(actual);
      const targetNum = Number(values[0]);
      return Number.isFinite(actualNum) && Number.isFinite(targetNum) && actualNum > targetNum;
    }
    case 'Lt': {
      if (!hasKey || values.length === 0) return false;
      const actualNum = Number(actual);
      const targetNum = Number(values[0]);
      return Number.isFinite(actualNum) && Number.isFinite(targetNum) && actualNum < targetNum;
    }
    default:
      return false;
  }
}

/**
 * Validates `affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution` against a node.
 */
export function matchesNodeAffinity(
  node: k8s.V1Node,
  affinity?: Record<string, unknown>,
): boolean {
  if (!affinity || typeof affinity !== 'object') {
    return true;
  }

  const nodeAffinity = affinity.nodeAffinity as Record<string, unknown> | undefined;
  const required = nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution as
    | { nodeSelectorTerms?: NodeSelectorTermLike[] }
    | undefined;
  const terms = required?.nodeSelectorTerms;
  if (!Array.isArray(terms) || terms.length === 0) {
    return true;
  }

  const labels = node.metadata?.labels ?? {};
  const fields: Record<string, string> = {};
  if (node.metadata?.name) {
    fields['metadata.name'] = node.metadata.name;
  }

  // Terms are OR'd; requirements within a term are AND'd
  return terms.some((term) => {
    const exprs = term.matchExpressions ?? [];
    const fieldReqs = term.matchFields ?? [];
    const exprOk = exprs.every((req) => evaluateRequirement(req, labels));
    const fieldOk = fieldReqs.every((req) => evaluateRequirement(req, fields));
    return exprOk && fieldOk;
  });
}

/**
 * Evaluates whether a node is eligible to schedule runner pods (§9.7).
 */
export function isNodeEligible(node: k8s.V1Node, runnerSpec: CapacityRunnerSpec): boolean {
  if (node.spec?.unschedulable === true) {
    return false;
  }

  const readyCond = (node.status?.conditions ?? []).find((c) => c.type === 'Ready');
  if (!readyCond || readyCond.status !== 'True') {
    return false;
  }

  const nodeLabels = node.metadata?.labels ?? {};
  for (const [k, v] of Object.entries(runnerSpec.nodeSelector ?? {})) {
    if (nodeLabels[k] !== v) {
      return false;
    }
  }

  const tolerations = runnerSpec.tolerations ?? [];
  for (const taint of node.spec?.taints ?? []) {
    if (!toleratesTaint(taint, tolerations)) {
      return false;
    }
  }

  if (!matchesNodeAffinity(node, runnerSpec.affinity)) {
    return false;
  }

  return true;
}

/**
 * Computes effective CPU (millis) and memory (bytes) requests for an existing pod,
 * following Kubernetes scheduling rules: `max(sum(containers), max(initContainers)) + overhead`.
 */
export function computeExistingPodRequests(pod: k8s.V1Pod): {
  cpuMillis: number;
  memoryBytes: number;
} {
  let containerCpu = 0;
  let containerMem = 0;

  for (const c of pod.spec?.containers ?? []) {
    const req = c.resources?.requests;
    containerCpu += safeParseCpuMillis(req?.cpu);
    containerMem += safeParseMemoryBytes(req?.memory);
  }

  let initMaxCpu = 0;
  let initMaxMem = 0;
  for (const ic of pod.spec?.initContainers ?? []) {
    const req = ic.resources?.requests;
    initMaxCpu = Math.max(initMaxCpu, safeParseCpuMillis(req?.cpu));
    initMaxMem = Math.max(initMaxMem, safeParseMemoryBytes(req?.memory));
  }

  const overheadCpu = safeParseCpuMillis(pod.spec?.overhead?.cpu);
  const overheadMem = safeParseMemoryBytes(pod.spec?.overhead?.memory);

  return {
    cpuMillis: Math.max(containerCpu, initMaxCpu) + overheadCpu,
    memoryBytes: Math.max(containerMem, initMaxMem) + overheadMem,
  };
}

function maxPodsOnResources(
  cpuMillis: number,
  memoryBytes: number,
  podsAvailable: number,
  podCpuMillis: number,
  podMemoryBytes: number,
  separate: boolean,
): number {
  if (podsAvailable <= 0) return 0;
  if (cpuMillis < podCpuMillis || memoryBytes < podMemoryBytes) return 0;
  if (separate) return 1;

  const byCpu = podCpuMillis > 0 ? Math.floor(cpuMillis / podCpuMillis) : podsAvailable;
  const byMem = podMemoryBytes > 0 ? Math.floor(memoryBytes / podMemoryBytes) : podsAvailable;
  return Math.max(0, Math.min(byCpu, byMem, podsAvailable));
}

function evaluateNodesAndPods(
  nodes: readonly k8s.V1Node[],
  allPods: readonly k8s.V1Pod[],
  runnerSpec: CapacityRunnerSpec,
  requestedPods: number,
  podReqCpuMillis: number,
  podReqMemBytes: number,
  separate: boolean,
): {
  eligibleNodes: NodeCapacitySummary[];
  fits: boolean;
  maxPodsFittable: number;
  singlePodFitsEligibleNode: boolean;
} {
  // Aggregate scheduled non-terminated pod usage per node
  const usageByNode = new Map<string, { cpuMillis: number; memoryBytes: number; pods: number }>();

  for (const pod of allPods) {
    const nodeName = pod.spec?.nodeName;
    if (!nodeName) continue;
    const phase = pod.status?.phase;
    if (phase === 'Succeeded' || phase === 'Failed') continue;

    const req = computeExistingPodRequests(pod);
    const existing = usageByNode.get(nodeName) ?? { cpuMillis: 0, memoryBytes: 0, pods: 0 };
    existing.cpuMillis += req.cpuMillis;
    existing.memoryBytes += req.memoryBytes;
    existing.pods += 1;
    usageByNode.set(nodeName, existing);
  }

  const eligibleSummaries: NodeCapacitySummary[] = [];
  let singlePodFitsEligibleNode = false;

  for (const node of nodes) {
    if (!isNodeEligible(node, runnerSpec)) {
      continue;
    }

    const name = node.metadata?.name ?? 'unknown';
    const allocCpu = safeParseCpuMillis(node.status?.allocatable?.cpu);
    const allocMem = safeParseMemoryBytes(node.status?.allocatable?.memory);
    const rawAllocPods = node.status?.allocatable?.pods;
    const allocPods =
      rawAllocPods !== undefined && rawAllocPods !== '' ? Math.max(0, Number(rawAllocPods)) : 110;

    if (allocPods >= 1 && allocCpu >= podReqCpuMillis && allocMem >= podReqMemBytes) {
      singlePodFitsEligibleNode = true;
    }

    const used = usageByNode.get(name) ?? { cpuMillis: 0, memoryBytes: 0, pods: 0 };
    const freeCpuMillis = Math.max(0, allocCpu - used.cpuMillis);
    const freeMemoryBytes = Math.max(0, allocMem - used.memoryBytes);
    const freePods = Math.max(0, allocPods - used.pods);

    const maxNewPods = maxPodsOnResources(
      freeCpuMillis,
      freeMemoryBytes,
      freePods,
      podReqCpuMillis,
      podReqMemBytes,
      separate,
    );

    eligibleSummaries.push({
      name,
      allocatableCpuMillis: allocCpu,
      allocatableMemoryBytes: allocMem,
      allocatablePods: allocPods,
      freeCpuMillis,
      freeMemoryBytes,
      freePods,
      maxNewPods,
      assignedPods: 0,
    });
  }

  // First-Fit Decreasing (FFD): sort nodes by descending free CPU, then free memory, then free pods
  eligibleSummaries.sort((a, b) => {
    if (b.freeCpuMillis !== a.freeCpuMillis) return b.freeCpuMillis - a.freeCpuMillis;
    if (b.freeMemoryBytes !== a.freeMemoryBytes) return b.freeMemoryBytes - a.freeMemoryBytes;
    return b.freePods - a.freePods;
  });

  const remaining = eligibleSummaries.map((n) => ({
    summary: n,
    cpu: n.freeCpuMillis,
    mem: n.freeMemoryBytes,
    pods: n.freePods,
    placed: 0,
  }));

  let placedTotal = 0;
  for (let i = 0; i < requestedPods; i++) {
    let placedThisPod = false;
    for (const bucket of remaining) {
      if (separate && bucket.placed >= 1) continue;
      if (
        bucket.pods >= 1 &&
        bucket.cpu >= podReqCpuMillis &&
        bucket.mem >= podReqMemBytes
      ) {
        bucket.cpu -= podReqCpuMillis;
        bucket.mem -= podReqMemBytes;
        bucket.pods -= 1;
        bucket.placed += 1;
        bucket.summary.assignedPods = bucket.placed;
        placedTotal += 1;
        placedThisPod = true;
        break;
      }
    }
    if (!placedThisPod) {
      break;
    }
  }

  const maxPodsFittable = eligibleSummaries.reduce((acc, n) => acc + n.maxNewPods, 0);
  const fits = eligibleSummaries.length > 0 && placedTotal >= requestedPods;

  return {
    eligibleNodes: eligibleSummaries,
    fits,
    maxPodsFittable,
    singlePodFitsEligibleNode,
  };
}

function evaluateResourceQuotas(
  quotas: readonly k8s.V1ResourceQuota[],
  requestedPods: number,
  podReqCpuMillis: number,
  podReqMemBytes: number,
  podLimCpuMillis: number,
  podLimMemBytes: number,
): {
  violations: QuotaViolation[];
  maxPodsAllowed: number | null;
} {
  const violations: QuotaViolation[] = [];
  let maxPodsAllowed: number | null = null;

  const trackCap = (cap: number): void => {
    const safeCap = Math.max(0, Math.floor(cap));
    maxPodsAllowed = maxPodsAllowed === null ? safeCap : Math.min(maxPodsAllowed, safeCap);
  };

  for (const quota of quotas) {
    const quotaName = quota.metadata?.name ?? 'unnamed-quota';
    const hard = quota.status?.hard ?? quota.spec?.hard ?? {};
    const used = quota.status?.used ?? {};

    // Pod count quotas
    for (const key of ['pods', 'count/pods'] as const) {
      if (hard[key] !== undefined) {
        const hardVal = Number(hard[key]);
        const usedVal = Number(used[key] ?? 0);
        if (Number.isFinite(hardVal) && Number.isFinite(usedVal)) {
          const avail = Math.max(0, hardVal - usedVal);
          trackCap(avail);
          if (requestedPods > avail) {
            violations.push({
              quotaName,
              resource: key,
              needed: String(requestedPods),
              available: String(avail),
              message: `ResourceQuota "${quotaName}" (${key}): requiere ${requestedPods} pods, disponibles ${avail}.`,
            });
          }
        }
      }
    }

    // CPU requests
    for (const key of ['requests.cpu', 'cpu'] as const) {
      if (hard[key] !== undefined && podReqCpuMillis > 0) {
        const avail = Math.max(0, safeParseCpuMillis(hard[key]) - safeParseCpuMillis(used[key]));
        const needed = podReqCpuMillis * requestedPods;
        trackCap(avail / podReqCpuMillis);
        if (needed > avail) {
          violations.push({
            quotaName,
            resource: key,
            needed: formatMillisToK8sCpu(needed),
            available: formatMillisToK8sCpu(avail),
            message: `ResourceQuota "${quotaName}" (${key}): requiere ${formatMillisToK8sCpu(needed)}, disponible ${formatMillisToK8sCpu(avail)}.`,
          });
        }
      }
    }

    // Memory requests
    for (const key of ['requests.memory', 'memory'] as const) {
      if (hard[key] !== undefined && podReqMemBytes > 0) {
        const avail = Math.max(0, safeParseMemoryBytes(hard[key]) - safeParseMemoryBytes(used[key]));
        const needed = podReqMemBytes * requestedPods;
        trackCap(avail / podReqMemBytes);
        if (needed > avail) {
          violations.push({
            quotaName,
            resource: key,
            needed: formatBytesToK8sMemory(needed),
            available: formatBytesToK8sMemory(avail),
            message: `ResourceQuota "${quotaName}" (${key}): requiere ${formatBytesToK8sMemory(needed)}, disponible ${formatBytesToK8sMemory(avail)}.`,
          });
        }
      }
    }

    // CPU limits
    if (hard['limits.cpu'] !== undefined && podLimCpuMillis > 0) {
      const avail = Math.max(
        0,
        safeParseCpuMillis(hard['limits.cpu']) - safeParseCpuMillis(used['limits.cpu']),
      );
      const needed = podLimCpuMillis * requestedPods;
      trackCap(avail / podLimCpuMillis);
      if (needed > avail) {
        violations.push({
          quotaName,
          resource: 'limits.cpu',
          needed: formatMillisToK8sCpu(needed),
          available: formatMillisToK8sCpu(avail),
          message: `ResourceQuota "${quotaName}" (limits.cpu): requiere ${formatMillisToK8sCpu(needed)}, disponible ${formatMillisToK8sCpu(avail)}.`,
        });
      }
    }

    // Memory limits
    if (hard['limits.memory'] !== undefined && podLimMemBytes > 0) {
      const avail = Math.max(
        0,
        safeParseMemoryBytes(hard['limits.memory']) - safeParseMemoryBytes(used['limits.memory']),
      );
      const needed = podLimMemBytes * requestedPods;
      trackCap(avail / podLimMemBytes);
      if (needed > avail) {
        violations.push({
          quotaName,
          resource: 'limits.memory',
          needed: formatBytesToK8sMemory(needed),
          available: formatBytesToK8sMemory(avail),
          message: `ResourceQuota "${quotaName}" (limits.memory): requiere ${formatBytesToK8sMemory(needed)}, disponible ${formatBytesToK8sMemory(avail)}.`,
        });
      }
    }
  }

  return { violations, maxPodsAllowed };
}

function evaluateLimitRanges(
  limitRanges: readonly k8s.V1LimitRange[],
  podReqCpuMillis: number,
  podReqMemBytes: number,
  podLimCpuMillis: number,
  podLimMemBytes: number,
): LimitRangeViolation[] {
  const violations: LimitRangeViolation[] = [];

  for (const lr of limitRanges) {
    const lrName = lr.metadata?.name ?? 'unnamed-limitrange';
    for (const item of lr.spec?.limits ?? []) {
      const scope = item.type ?? '';
      if (scope !== 'Container' && scope !== 'Pod') {
        continue;
      }

      if (item.min?.cpu !== undefined) {
        const minCpu = safeParseCpuMillis(item.min.cpu);
        if (podReqCpuMillis > 0 && podReqCpuMillis < minCpu) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'cpu',
            message: `LimitRange "${lrName}" (${scope}): requests.cpu (${formatMillisToK8sCpu(podReqCpuMillis)}) es menor que el mínimo (${formatMillisToK8sCpu(minCpu)}).`,
          });
        }
        if (podLimCpuMillis > 0 && podLimCpuMillis < minCpu) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'cpu',
            message: `LimitRange "${lrName}" (${scope}): limits.cpu (${formatMillisToK8sCpu(podLimCpuMillis)}) es menor que el mínimo (${formatMillisToK8sCpu(minCpu)}).`,
          });
        }
      }

      if (item.max?.cpu !== undefined) {
        const maxCpu = safeParseCpuMillis(item.max.cpu);
        if (podReqCpuMillis > maxCpu) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'cpu',
            message: `LimitRange "${lrName}" (${scope}): requests.cpu (${formatMillisToK8sCpu(podReqCpuMillis)}) supera el máximo (${formatMillisToK8sCpu(maxCpu)}).`,
          });
        }
        if (podLimCpuMillis > maxCpu) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'cpu',
            message: `LimitRange "${lrName}" (${scope}): limits.cpu (${formatMillisToK8sCpu(podLimCpuMillis)}) supera el máximo (${formatMillisToK8sCpu(maxCpu)}).`,
          });
        }
      }

      if (item.min?.memory !== undefined) {
        const minMem = safeParseMemoryBytes(item.min.memory);
        if (podReqMemBytes > 0 && podReqMemBytes < minMem) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'memory',
            message: `LimitRange "${lrName}" (${scope}): requests.memory (${formatBytesToK8sMemory(podReqMemBytes)}) es menor que el mínimo (${formatBytesToK8sMemory(minMem)}).`,
          });
        }
        if (podLimMemBytes > 0 && podLimMemBytes < minMem) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'memory',
            message: `LimitRange "${lrName}" (${scope}): limits.memory (${formatBytesToK8sMemory(podLimMemBytes)}) es menor que el mínimo (${formatBytesToK8sMemory(minMem)}).`,
          });
        }
      }

      if (item.max?.memory !== undefined) {
        const maxMem = safeParseMemoryBytes(item.max.memory);
        if (podReqMemBytes > maxMem) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'memory',
            message: `LimitRange "${lrName}" (${scope}): requests.memory (${formatBytesToK8sMemory(podReqMemBytes)}) supera el máximo (${formatBytesToK8sMemory(maxMem)}).`,
          });
        }
        if (podLimMemBytes > maxMem) {
          violations.push({
            limitRangeName: lrName,
            scope,
            resource: 'memory',
            message: `LimitRange "${lrName}" (${scope}): limits.memory (${formatBytesToK8sMemory(podLimMemBytes)}) supera el máximo (${formatBytesToK8sMemory(maxMem)}).`,
          });
        }
      }
    }
  }

  return violations;
}

function collectActiveTestRuns(
  testRuns: readonly TestRunResource[],
  currentUser?: string,
): ActiveTestRunInfo[] {
  const active: ActiveTestRunInfo[] = [];

  for (const tr of testRuns) {
    const stage = String(tr.status?.stage ?? '').toLowerCase();
    if (TERMINATED_TESTRUN_STAGES.has(stage)) {
      continue;
    }

    const name = tr.metadata?.name ?? 'unknown';
    const user = tr.metadata?.labels?.[LABEL_USER] ?? 'unknown';
    const parallelism = tr.spec?.parallelism ?? 1;
    const req = tr.spec?.runner?.resources?.requests ?? tr.spec?.runner?.resources?.limits;
    const estimatedCpuMillis = safeParseCpuMillis(req?.cpu) * parallelism;
    const estimatedMemoryBytes = safeParseMemoryBytes(req?.memory) * parallelism;

    active.push({
      name,
      user,
      stage: String(tr.status?.stage ?? ''),
      parallelism,
      estimatedCpuMillis,
      estimatedMemoryBytes,
      isCurrentUser: Boolean(currentUser && user === currentUser),
    });
  }

  return active;
}

function buildAlternatives(params: {
  plan: SmartPlan;
  requestedPods: number;
  maxPodsFittable: number | null;
  podReqCpuMillis: number;
  podReqMemBytes: number;
  activeTestRuns: readonly ActiveTestRunInfo[];
  maxVUsPerPod?: number;
}): CapacityAlternative[] {
  const {
    plan,
    requestedPods,
    maxPodsFittable,
    podReqCpuMillis,
    podReqMemBytes,
    activeTestRuns,
    maxVUsPerPod,
  } = params;
  const alternatives: CapacityAlternative[] = [];

  // Option A: Reduce tolerance so fewer maxVUs (and pods) are needed
  if (
    plan.smartEnabled &&
    plan.tolerance > 1 &&
    maxPodsFittable !== null &&
    maxPodsFittable >= 1 &&
    maxPodsFittable < requestedPods
  ) {
    const scaledTol = Math.floor((plan.tolerance * maxPodsFittable) / requestedPods);
    const suggestedTolerance = Math.max(1, Math.min(plan.tolerance - 1, scaledTol));
    const resultingPods = Math.max(
      1,
      Math.min(maxPodsFittable, Math.ceil((requestedPods * suggestedTolerance) / plan.tolerance)),
    );
    alternatives.push({
      kind: 'reduce-tolerance',
      description: `--tolerance ${suggestedTolerance} → ~${resultingPods} pods`,
      flagHint: `--tolerance ${suggestedTolerance}`,
      resultingPods,
      suggestedTolerance,
    });
  }

  // Option B: Larger pods / higher maxVUsPerPod to reduce pod count
  if (
    maxPodsFittable !== null &&
    maxPodsFittable >= 1 &&
    maxPodsFittable < requestedPods &&
    plan.peakConcurrentMaxVUs > 0
  ) {
    const targetPods = maxPodsFittable;
    const currentCap = maxVUsPerPod ?? plan.vusPerPod;
    const suggestedMaxVUsPerPod = Math.ceil(plan.peakConcurrentMaxVUs / targetPods);
    if (suggestedMaxVUsPerPod > currentCap) {
      const scaleFactor = requestedPods / targetPods;
      const scaledCpu =
        podReqCpuMillis > 0 ? formatMillisToK8sCpu(Math.ceil(podReqCpuMillis * scaleFactor)) : undefined;
      const scaledMem =
        podReqMemBytes > 0 ? formatBytesToK8sMemory(Math.ceil(podReqMemBytes * scaleFactor)) : undefined;
      const sizingNote =
        scaledCpu || scaledMem
          ? ` (${[scaledCpu ? `${scaledCpu} CPU` : '', scaledMem ? `${scaledMem} RAM` : ''].filter(Boolean).join(', ')})`
          : '';
      alternatives.push({
        kind: 'larger-pods',
        description: `Aumentar auto.maxVUsPerPod a ${suggestedMaxVUsPerPod}${sizingNote} → ${targetPods} pods`,
        resultingPods: targetPods,
        suggestedMaxVUsPerPod,
      });
    }
  }

  // Option C: Inform about concurrent active TestRuns consuming cluster resources
  if (activeTestRuns.length > 0) {
    const totalCpu = activeTestRuns.reduce((sum, r) => sum + r.estimatedCpuMillis, 0);
    const totalMem = activeTestRuns.reduce((sum, r) => sum + r.estimatedMemoryBytes, 0);
    const users = Array.from(new Set(activeTestRuns.map((r) => r.user))).join(', ');
    const usageParts: string[] = [];
    if (totalCpu > 0) usageParts.push(`${formatMillisToK8sCpu(totalCpu)} CPU`);
    if (totalMem > 0) usageParts.push(`${formatBytesToK8sMemory(totalMem)} RAM`);
    const usageSuffix = usageParts.length > 0 ? ` usando ~${usageParts.join(', ')}` : '';
    alternatives.push({
      kind: 'wait-active-runs',
      description: `Hay ${activeTestRuns.length} TestRun(s) activo(s) (usuario: ${users})${usageSuffix}`,
    });
  }

  return alternatives;
}

/**
 * Fetches all permitted cluster capacity inputs in a single parallel batch.
 * Individual call failures degrade to null so evaluation falls back cleanly.
 */
export async function fetchClusterCapacitySnapshot(
  input: FetchClusterCapacitySnapshotInput,
): Promise<CapacitySnapshot> {
  const { namespace, capabilities, client, timer } = input;
  const safeMeasure = async <T>(label: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await (timer ? timer.measure(label, fn) : fn());
    } catch {
      return null;
    }
  };

  const canCheckNodes = Boolean(capabilities.canListNodes && capabilities.canListAllPods);

  const [existingRuns, rawNodes, rawAllPods, quotas, limitRanges] = await Promise.all([
    safeMeasure('k8s.capacity.listTestRuns', () => client.listTestRuns(namespace)),
    canCheckNodes
      ? safeMeasure('k8s.capacity.listNodes', () => client.listNodes())
      : Promise.resolve(null),
    canCheckNodes
      ? safeMeasure('k8s.capacity.listAllPods', () =>
          client.listAllPods(undefined, undefined, {
            fieldSelector: ACTIVE_PODS_FIELD_SELECTOR,
          }),
        )
      : Promise.resolve(null),
    capabilities.canReadResourceQuotas
      ? safeMeasure('k8s.capacity.listResourceQuotas', () =>
          client.listResourceQuotas(namespace),
        )
      : Promise.resolve(null),
    capabilities.canReadLimitRanges
      ? safeMeasure('k8s.capacity.listLimitRanges', () => client.listLimitRanges(namespace))
      : Promise.resolve(null),
  ]);

  // Treat node check as not performed if either listNodes or listAllPods failed
  const hasNodesAndPods = rawNodes !== null && rawAllPods !== null;

  return {
    existingRuns,
    nodes: hasNodesAndPods ? rawNodes : null,
    allPods: hasNodesAndPods ? rawAllPods : null,
    quotas,
    limitRanges,
  };
}

/**
 * Evaluates cluster capacity prior to deploying a TestRun (§9.7):
 * Step 1: Eligible nodes (nodeSelector/tolerations/affinity/unschedulable/Ready) minus scheduled pod requests + FFD bin packing.
 * Step 2: Namespace ResourceQuota and LimitRange validation.
 * Step 3: Graceful fallback to `events-only` post-deploy monitoring if RBAC lacks read permissions.
 */
export async function evaluateClusterCapacity(
  input: EvaluateClusterCapacityInput,
): Promise<CapacityEvaluationResult> {
  const {
    plan,
    runnerSpec,
    namespace,
    capabilities,
    client,
    capacityCheck,
    autoscaling,
    currentUser,
    timer,
  } = input;

  const requestedPods = plan.parallelism;
  const separate = input.separate ?? runnerSpec.separate ?? false;
  const footprint = resolvePodResourceFootprint(plan, runnerSpec);

  if (capacityCheck === 'off') {
    return {
      method: 'skipped',
      fits: true,
      shouldBlock: false,
      requestedPods,
      maxPodsFittable: null,
      singlePodFitsEligibleNode: null,
      podRequestCpuMillis: footprint.requestCpuMillis,
      podRequestMemoryBytes: footprint.requestMemoryBytes,
      podLimitCpuMillis: footprint.limitCpuMillis,
      podLimitMemoryBytes: footprint.limitMemoryBytes,
      eligibleNodeCount: 0,
      totalNodeCount: 0,
      nodeSummaries: [],
      quotaViolations: [],
      limitRangeViolations: [],
      activeTestRuns: [],
      warnings: [],
      reasons: [],
      alternatives: [],
    };
  }

  const snapshot =
    input.prefetchedSnapshot ??
    (await fetchClusterCapacitySnapshot({
      namespace,
      capabilities,
      client,
      timer,
    }));

  const warnings: string[] = [];
  const reasons: string[] = [];

  // Check concurrent active TestRuns in the namespace
  const activeTestRuns: ActiveTestRunInfo[] =
    snapshot.existingRuns !== null
      ? collectActiveTestRuns(snapshot.existingRuns, currentUser)
      : [];

  if (activeTestRuns.length > 0) {
    const users = Array.from(new Set(activeTestRuns.map((r) => r.user))).join(', ');
    const totalCpu = activeTestRuns.reduce((sum, r) => sum + r.estimatedCpuMillis, 0);
    const totalMem = activeTestRuns.reduce((sum, r) => sum + r.estimatedMemoryBytes, 0);
    const resourceParts: string[] = [];
    if (totalCpu > 0) resourceParts.push(`~${formatMillisToK8sCpu(totalCpu)} CPU`);
    if (totalMem > 0) resourceParts.push(`~${formatBytesToK8sMemory(totalMem)} RAM`);
    const resourceText = resourceParts.length > 0 ? ` (${resourceParts.join(', ')})` : '';
    warnings.push(
      `${activeTestRuns.length} TestRun(s) activo(s) en el namespace "${namespace}" (usuario: ${users})${resourceText}; pueden competir por recursos y afectar las métricas del SUT.`,
    );
  }

  // Step 1: Nodes + Cluster-wide Pods
  let nodeCheckPerformed = false;
  let totalNodeCount = 0;
  let eligibleNodeCount = 0;
  let nodeSummaries: NodeCapacitySummary[] = [];
  let nodesFit = true;
  let nodeMaxPodsFittable: number | null = null;
  let singlePodFitsEligibleNode: boolean | null = null;

  if (snapshot.nodes !== null && snapshot.allPods !== null) {
    nodeCheckPerformed = true;
    totalNodeCount = snapshot.nodes.length;

    const nodeEval = evaluateNodesAndPods(
      snapshot.nodes,
      snapshot.allPods,
      runnerSpec,
      requestedPods,
      footprint.requestCpuMillis,
      footprint.requestMemoryBytes,
      separate,
    );

    nodeSummaries = nodeEval.eligibleNodes;
    eligibleNodeCount = nodeEval.eligibleNodes.length;
    nodesFit = nodeEval.fits;
    nodeMaxPodsFittable = nodeEval.maxPodsFittable;
    singlePodFitsEligibleNode = nodeEval.singlePodFitsEligibleNode;

    if (eligibleNodeCount === 0) {
      reasons.push(
        'No hay nodos elegibles que cumplan nodeSelector, tolerations, nodeAffinity y estado Ready/schedulable.',
      );
    } else if (!singlePodFitsEligibleNode) {
      reasons.push(
        `Un pod individual (${formatMillisToK8sCpu(footprint.requestCpuMillis)} CPU, ${formatBytesToK8sMemory(
          footprint.requestMemoryBytes,
        )} RAM) supera la capacidad allocatable de todos los nodos elegibles (${eligibleNodeCount}).`,
      );
    } else if (!nodesFit) {
      const cpuStr =
        footprint.requestCpuMillis > 0 ? ` × ${formatMillisToK8sCpu(footprint.requestCpuMillis)} CPU` : '';
      const memStr =
        footprint.requestMemoryBytes > 0
          ? ` / ${formatBytesToK8sMemory(footprint.requestMemoryBytes)} RAM`
          : '';
      const separateNote = separate ? ' (con separate=true: máx 1 pod por nodo)' : '';
      reasons.push(
        `El plan requiere ${requestedPods} pods${cpuStr}${memStr}${separateNote}; hay capacidad inmediata para ${nodeMaxPodsFittable}.`,
      );
    }
  }

  // Step 2: ResourceQuotas & LimitRanges
  let quotaCheckPerformed = false;
  let quotaViolations: QuotaViolation[] = [];
  let limitRangeViolations: LimitRangeViolation[] = [];
  let quotaMaxPodsAllowed: number | null = null;

  if (snapshot.quotas !== null) {
    quotaCheckPerformed = true;
    const quotaEval = evaluateResourceQuotas(
      snapshot.quotas,
      requestedPods,
      footprint.requestCpuMillis,
      footprint.requestMemoryBytes,
      footprint.limitCpuMillis,
      footprint.limitMemoryBytes,
    );
    quotaViolations = quotaEval.violations;
    quotaMaxPodsAllowed = quotaEval.maxPodsAllowed;
    for (const v of quotaViolations) {
      reasons.push(v.message);
    }
  }

  if (snapshot.limitRanges !== null) {
    quotaCheckPerformed = true;
    limitRangeViolations = evaluateLimitRanges(
      snapshot.limitRanges,
      footprint.requestCpuMillis,
      footprint.requestMemoryBytes,
      footprint.limitCpuMillis,
      footprint.limitMemoryBytes,
    );
    for (const v of limitRangeViolations) {
      reasons.push(v.message);
    }
  }

  // Determine evaluation method (Step 3 fallback if neither nodes nor quotas were readable)
  let method: CapacityEvaluationMethod;
  if (nodeCheckPerformed && quotaCheckPerformed) {
    method = 'nodes+quotas';
  } else if (nodeCheckPerformed) {
    method = 'nodes';
  } else if (quotaCheckPerformed) {
    method = 'quotas';
  } else {
    method = 'events-only';
    warnings.push(
      'No hay permisos RBAC para inspeccionar nodos ni cuotas; se monitorearán eventos FailedScheduling tras el despliegue.',
    );
  }

  // Combine tightest pod cap
  let maxPodsFittable: number | null = null;
  if (nodeMaxPodsFittable !== null && quotaMaxPodsAllowed !== null) {
    maxPodsFittable = Math.min(nodeMaxPodsFittable, quotaMaxPodsAllowed);
  } else if (nodeMaxPodsFittable !== null) {
    maxPodsFittable = nodeMaxPodsFittable;
  } else if (quotaMaxPodsAllowed !== null) {
    maxPodsFittable = quotaMaxPodsAllowed;
  }

  const quotaExceeded = quotaViolations.length > 0 || limitRangeViolations.length > 0;
  const nodeCapacityExceeded = nodeCheckPerformed && !nodesFit;
  const singlePodExceedsNode = nodeCheckPerformed && singlePodFitsEligibleNode === false;
  const rawFits = !quotaExceeded && !nodeCapacityExceeded;

  let fits = rawFits;
  let shouldBlock = false;

  if (capacityCheck === 'warn') {
    if (!rawFits) {
      for (const r of reasons) {
        warnings.push(r);
      }
    }
    fits = true;
    shouldBlock = false;
  } else if (capacityCheck === 'strict') {
    fits = rawFits;
    shouldBlock = !rawFits;
  } else {
    // capacityCheck === 'auto'
    if (quotaExceeded || singlePodExceedsNode) {
      fits = false;
      shouldBlock = true;
    } else if (nodeCapacityExceeded) {
      if (autoscaling) {
        fits = false;
        shouldBlock = false;
        warnings.push(
          `Capacidad inmediata de nodos insuficiente (${nodeMaxPodsFittable}/${requestedPods} pods), pero cluster.autoscaling está activo; el cluster podrá escalar nodos nuevos.`,
        );
      } else {
        fits = false;
        shouldBlock = true;
      }
    } else {
      fits = true;
      shouldBlock = false;
    }
  }

  const alternatives = !rawFits
    ? buildAlternatives({
        plan,
        requestedPods,
        maxPodsFittable,
        podReqCpuMillis: footprint.requestCpuMillis,
        podReqMemBytes: footprint.requestMemoryBytes,
        activeTestRuns,
        maxVUsPerPod: input.maxVUsPerPod,
      })
    : [];

  return {
    method,
    fits,
    shouldBlock,
    requestedPods,
    maxPodsFittable,
    singlePodFitsEligibleNode,
    podRequestCpuMillis: footprint.requestCpuMillis,
    podRequestMemoryBytes: footprint.requestMemoryBytes,
    podLimitCpuMillis: footprint.limitCpuMillis,
    podLimitMemoryBytes: footprint.limitMemoryBytes,
    eligibleNodeCount,
    totalNodeCount,
    nodeSummaries,
    quotaViolations,
    limitRangeViolations,
    activeTestRuns,
    warnings,
    reasons,
    alternatives,
  };
}
