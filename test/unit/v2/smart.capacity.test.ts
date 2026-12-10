import { describe, expect, jest, test } from '@jest/globals';
import type * as k8s from '@kubernetes/client-node';
import {
  ACTIVE_PODS_FIELD_SELECTOR,
  evaluateClusterCapacity,
  fetchClusterCapacitySnapshot,
  isNodeEligible,
  type CapacityClientLike,
} from '../../../src/core/smart/capacity';
import type { SmartPlan } from '../../../src/core/smart/types';
import { LABEL_USER, type ClusterCapabilities, type TestRunResource } from '../../../src/core/k8s/types';
import { PhaseTimer } from '../../../src/ui/timing';

function makePlan(overrides: Partial<SmartPlan> = {}): SmartPlan {
  return {
    smartEnabled: true,
    source: 'calibrated',
    tolerance: 3,
    safetyFactor: 1.2,
    qos: 'burstable',
    scenarios: [],
    modifiedScenarios: {},
    peakConcurrentMaxVUs: 2400,
    peakConcurrentPreAllocatedVUs: 800,
    parallelism: 6,
    parallelismSource: 'auto',
    vusPerPod: 400,
    podResources: null,
    timeline: {
      peakMaxVUs: 2400,
      peakPreAllocatedVUs: 800,
      totalDurationSec: 600,
      recommendedWaitTimeoutSec: 720,
      windows: [],
    },
    warnings: [],
    ...overrides,
  };
}

function makeNode(params: {
  name: string;
  cpu?: string;
  memory?: string;
  pods?: string;
  labels?: Record<string, string>;
  taints?: k8s.V1Taint[];
  unschedulable?: boolean;
  ready?: boolean;
}): k8s.V1Node {
  return {
    metadata: {
      name: params.name,
      labels: params.labels ?? {},
    },
    spec: {
      unschedulable: params.unschedulable ?? false,
      taints: params.taints ?? [],
    },
    status: {
      conditions: [
        {
          type: 'Ready',
          status: params.ready === false ? 'False' : 'True',
        },
      ],
      allocatable: {
        cpu: params.cpu ?? '4',
        memory: params.memory ?? '8Gi',
        pods: params.pods ?? '110',
      },
    },
  };
}

function makePod(params: {
  name: string;
  nodeName?: string;
  phase?: string;
  cpu?: string;
  memory?: string;
}): k8s.V1Pod {
  return {
    metadata: { name: params.name },
    spec: {
      nodeName: params.nodeName,
      containers: [
        {
          name: 'app',
          resources: {
            requests: {
              ...(params.cpu ? { cpu: params.cpu } : {}),
              ...(params.memory ? { memory: params.memory } : {}),
            },
          },
        },
      ],
    },
    status: {
      phase: params.phase ?? 'Running',
    },
  };
}

function makeClient(data: {
  nodes?: k8s.V1Node[];
  pods?: k8s.V1Pod[];
  quotas?: k8s.V1ResourceQuota[];
  limitRanges?: k8s.V1LimitRange[];
  testRuns?: TestRunResource[];
} = {}): CapacityClientLike {
  return {
    listNodes: jest.fn(async () => data.nodes ?? []),
    listAllPods: jest.fn(async () => data.pods ?? []),
    listResourceQuotas: jest.fn(async () => data.quotas ?? []),
    listLimitRanges: jest.fn(async () => data.limitRanges ?? []),
    listTestRuns: jest.fn(async () => data.testRuns ?? []),
  };
}

const FULL_CAPS: Partial<ClusterCapabilities> = {
  canListNodes: true,
  canListAllPods: true,
  canReadResourceQuotas: true,
  canReadLimitRanges: true,
};

describe('smart capacity evaluation (§9.7)', () => {
  test('filters ineligible nodes by unschedulable, Ready, nodeSelector, taints, and nodeAffinity', () => {
    const goodNode = makeNode({
      name: 'node-ok',
      labels: { pool: 'loadgen', zone: 'us-east-1a', tier: '2' },
      taints: [
        { key: 'workload', value: 'perf', effect: 'NoSchedule' },
        { key: 'soft', value: 'true', effect: 'PreferNoSchedule' },
      ],
    });
    const cordonedNode = makeNode({
      name: 'node-cordoned',
      labels: { pool: 'loadgen', zone: 'us-east-1a', tier: '2' },
      unschedulable: true,
    });
    const notReadyNode = makeNode({
      name: 'node-notready',
      labels: { pool: 'loadgen', zone: 'us-east-1a', tier: '2' },
      ready: false,
    });
    const wrongSelectorNode = makeNode({
      name: 'node-wrong-label',
      labels: { pool: 'general', zone: 'us-east-1a', tier: '2' },
    });
    const untoleratedNoExecute = makeNode({
      name: 'node-tainted',
      labels: { pool: 'loadgen', zone: 'us-east-1a', tier: '2' },
      taints: [{ key: 'dedicated', value: 'gpu', effect: 'NoExecute' }],
    });
    const wrongAffinityNode = makeNode({
      name: 'node-wrong-affinity',
      labels: { pool: 'loadgen', zone: 'eu-west-1a', tier: '1' },
    });

    const runnerSpec = {
      nodeSelector: { pool: 'loadgen' },
      tolerations: [{ key: 'workload', operator: 'Equal', value: 'perf', effect: 'NoSchedule' }],
      affinity: {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: [
              {
                matchExpressions: [
                  { key: 'zone', operator: 'In', values: ['us-east-1a', 'us-east-1b'] },
                  { key: 'zone', operator: 'NotIn', values: ['eu-west-1a'] },
                  { key: 'pool', operator: 'Exists' },
                  { key: 'deprecated', operator: 'DoesNotExist' },
                  { key: 'tier', operator: 'Gt', values: ['1'] },
                  { key: 'tier', operator: 'Lt', values: ['5'] },
                ],
              },
            ],
          },
        },
      },
    };

    expect(isNodeEligible(goodNode, runnerSpec)).toBe(true);
    expect(isNodeEligible(cordonedNode, runnerSpec)).toBe(false);
    expect(isNodeEligible(notReadyNode, runnerSpec)).toBe(false);
    expect(isNodeEligible(wrongSelectorNode, runnerSpec)).toBe(false);
    expect(isNodeEligible(untoleratedNoExecute, runnerSpec)).toBe(false);
    expect(isNodeEligible(wrongAffinityNode, runnerSpec)).toBe(false);
  });

  test('subtracts active pod requests (ignoring Succeeded/Failed) and enforces allocatable.pods', async () => {
    const nodes = [
      makeNode({ name: 'n1', cpu: '4', memory: '8Gi', pods: '4' }),
      makeNode({ name: 'n2', cpu: '4', memory: '8Gi', pods: '3' }),
    ];
    const pods = [
      // n1: 1 running pod using 1 CPU, 2Gi -> free: 3 CPU, 6Gi, 3 pod slots -> fits 3 pods of 1 CPU/1Gi
      makePod({ name: 'p1', nodeName: 'n1', phase: 'Running', cpu: '1', memory: '2Gi' }),
      // Succeeded & Failed pods on n1 MUST be ignored
      makePod({ name: 'p-done', nodeName: 'n1', phase: 'Succeeded', cpu: '3', memory: '6Gi' }),
      makePod({ name: 'p-fail', nodeName: 'n1', phase: 'Failed', cpu: '3', memory: '6Gi' }),
      // n2: 2 running pods using 500m each -> free: 3 CPU, 6Gi, ONLY 1 pod slot left!
      makePod({ name: 'p2', nodeName: 'n2', phase: 'Running', cpu: '500m', memory: '1Gi' }),
      makePod({ name: 'p3', nodeName: 'n2', phase: 'Pending', cpu: '500m', memory: '1Gi' }),
    ];

    const result = await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 5 }),
      runnerSpec: { resources: { requests: { cpu: '1', memory: '1Gi' } } },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: makeClient({ nodes, pods }),
      capacityCheck: 'auto',
      autoscaling: false,
    });

    // n1 can take 3 pods (limited by 3 free CPU and 3 free pod slots), n2 can take 1 pod (limited by freePods=1) => max 4
    expect(result.eligibleNodeCount).toBe(2);
    expect(result.maxPodsFittable).toBe(4);
    expect(result.fits).toBe(false);
    expect(result.shouldBlock).toBe(true);
  });

  test('bin packing respects separate=true (max 1 pod per node)', async () => {
    const nodes = [
      makeNode({ name: 'n1', cpu: '16', memory: '32Gi' }),
      makeNode({ name: 'n2', cpu: '16', memory: '32Gi' }),
    ];

    const normal = await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 4 }),
      runnerSpec: { resources: { requests: { cpu: '2', memory: '2Gi' } } },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: makeClient({ nodes }),
      capacityCheck: 'auto',
      autoscaling: false,
      separate: false,
    });
    expect(normal.fits).toBe(true);
    expect(normal.shouldBlock).toBe(false);

    const separated = await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 4 }),
      runnerSpec: { resources: { requests: { cpu: '2', memory: '2Gi' } } },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: makeClient({ nodes }),
      capacityCheck: 'auto',
      autoscaling: false,
      separate: true,
    });
    expect(separated.fits).toBe(false);
    expect(separated.shouldBlock).toBe(true);
    expect(separated.maxPodsFittable).toBe(2);
  });

  test('validates ResourceQuota and LimitRange even when nodes have plenty of capacity', async () => {
    const nodes = [makeNode({ name: 'big-node', cpu: '32', memory: '64Gi' })];
    const quotas: k8s.V1ResourceQuota[] = [
      {
        metadata: { name: 'perf-quota' },
        status: {
          hard: { 'requests.cpu': '8', 'limits.memory': '16Gi', pods: '10' },
          used: { 'requests.cpu': '4', 'limits.memory': '4Gi', pods: '2' },
        },
      },
    ];
    const limitRanges: k8s.V1LimitRange[] = [
      {
        metadata: { name: 'perf-limits' },
        spec: {
          limits: [
            {
              type: 'Container',
              min: { cpu: '250m', memory: '128Mi' },
              max: { cpu: '2', memory: '4Gi' },
            },
          ],
        },
      },
    ];

    // 4 pods x 2 CPU = 8 CPU needed, but only 4 CPU left in quota; limits.memory=6Gi exceeds LimitRange max 4Gi
    const res = await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 4 }),
      runnerSpec: {
        resources: {
          requests: { cpu: '2', memory: '2Gi' },
          limits: { cpu: '2', memory: '6Gi' },
        },
      },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: makeClient({ nodes, quotas, limitRanges }),
      capacityCheck: 'auto',
      autoscaling: true, // quota/LimitRange MUST still block even when autoscaling is true
    });

    expect(res.method).toBe('nodes+quotas');
    expect(res.quotaViolations.length).toBeGreaterThanOrEqual(1);
    expect(res.limitRangeViolations.length).toBeGreaterThanOrEqual(1);
    expect(res.fits).toBe(false);
    expect(res.shouldBlock).toBe(true);
  });

  test('applies capacityCheck (auto, strict, warn, off) with autoscaling=true correctly', async () => {
    // 2 nodes x 4 CPU, currently holding 2 CPU each -> free = 2 pods of 2 CPU each; plan asks for 6 pods x 2 CPU
    const nodes = [
      makeNode({ name: 'n1', cpu: '4', memory: '8Gi' }),
      makeNode({ name: 'n2', cpu: '4', memory: '8Gi' }),
    ];
    const pods = [
      makePod({ name: 'existing-1', nodeName: 'n1', cpu: '2', memory: '2Gi' }),
      makePod({ name: 'existing-2', nodeName: 'n2', cpu: '2', memory: '2Gi' }),
    ];

    const baseInput = {
      plan: makePlan({ parallelism: 6, tolerance: 3 }),
      runnerSpec: { resources: { requests: { cpu: '2', memory: '2Gi' } } },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: makeClient({ nodes, pods }),
      autoscaling: true,
    };

    // auto + autoscaling=true (single pod fits allocatable 4 CPU): does NOT block, emits informational warning
    const autoAuto = await evaluateClusterCapacity({ ...baseInput, capacityCheck: 'auto' });
    expect(autoAuto.singlePodFitsEligibleNode).toBe(true);
    expect(autoAuto.shouldBlock).toBe(false);
    expect(autoAuto.warnings.some((w) => w.includes('autoscaling'))).toBe(true);

    // auto + autoscaling=true when a SINGLE pod exceeds every node's allocatable -> MUST block
    const tooBigPod = await evaluateClusterCapacity({
      ...baseInput,
      runnerSpec: { resources: { requests: { cpu: '8', memory: '2Gi' } } },
      capacityCheck: 'auto',
    });
    expect(tooBigPod.singlePodFitsEligibleNode).toBe(false);
    expect(tooBigPod.shouldBlock).toBe(true);

    // strict + autoscaling=true -> ALWAYS blocks when current capacity is insufficient
    const strictAuto = await evaluateClusterCapacity({ ...baseInput, capacityCheck: 'strict' });
    expect(strictAuto.fits).toBe(false);
    expect(strictAuto.shouldBlock).toBe(true);

    // warn -> reports warning, fits=true, shouldBlock=false
    const warnMode = await evaluateClusterCapacity({
      ...baseInput,
      autoscaling: false,
      capacityCheck: 'warn',
    });
    expect(warnMode.fits).toBe(true);
    expect(warnMode.shouldBlock).toBe(false);
    expect(warnMode.warnings.length).toBeGreaterThan(0);

    // off -> skips checks completely
    const offClient = makeClient({ nodes, pods });
    const offMode = await evaluateClusterCapacity({
      ...baseInput,
      client: offClient,
      capacityCheck: 'off',
    });
    expect(offMode.method).toBe('skipped');
    expect(offMode.fits).toBe(true);
    expect(offMode.shouldBlock).toBe(false);
    expect(offClient.listNodes).not.toHaveBeenCalled();
  });

  test('proposes alternatives (reduced tolerance, larger pods) and warns about concurrent active TestRuns', async () => {
    const nodes = [
      makeNode({ name: 'n1', cpu: '6', memory: '16Gi' }),
      makeNode({ name: 'n2', cpu: '6', memory: '16Gi' }),
      makeNode({ name: 'n3', cpu: '6', memory: '16Gi' }),
    ];
    // Existing active TestRun by jperez holding 3 pods x 2 CPU = 6 CPU
    const pods = [
      makePod({ name: 'other-1', nodeName: 'n1', cpu: '2', memory: '2Gi' }),
      makePod({ name: 'other-2', nodeName: 'n2', cpu: '2', memory: '2Gi' }),
      makePod({ name: 'other-3', nodeName: 'n3', cpu: '2', memory: '2Gi' }),
    ];
    const testRuns: TestRunResource[] = [
      {
        apiVersion: 'k6.io/v1alpha1',
        kind: 'TestRun',
        metadata: { name: 'other-run', labels: { [LABEL_USER]: 'jperez' } },
        spec: {
          parallelism: 3,
          script: { configMap: { name: 'cm', file: 'a.tar' } },
          runner: { resources: { requests: { cpu: '2', memory: '2Gi' } } },
        },
        status: { stage: 'started' },
      },
      {
        apiVersion: 'k6.io/v1alpha1',
        kind: 'TestRun',
        metadata: { name: 'done-run', labels: { [LABEL_USER]: 'olduser' } },
        spec: { parallelism: 10, script: { configMap: { name: 'cm2', file: 'b.tar' } } },
        status: { stage: 'finished' },
      },
    ];

    // Free capacity = 3 nodes * 4 CPU = 12 CPU -> 6 pods of 2 CPU max; plan wants 9 pods of 2 CPU
    const res = await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 9, tolerance: 3, peakConcurrentMaxVUs: 3600, vusPerPod: 400 }),
      runnerSpec: { resources: { requests: { cpu: '2', memory: '2Gi' } } },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: makeClient({ nodes, pods, testRuns }),
      capacityCheck: 'auto',
      autoscaling: false,
      currentUser: 'alice',
    });

    expect(res.fits).toBe(false);
    expect(res.shouldBlock).toBe(true);
    expect(res.maxPodsFittable).toBe(6);

    // Active TestRuns excludes finished run and reports jperez's run
    expect(res.activeTestRuns).toHaveLength(1);
    expect(res.activeTestRuns[0].user).toBe('jperez');
    expect(res.activeTestRuns[0].estimatedCpuMillis).toBe(6000);
    expect(res.warnings.some((w) => w.includes('jperez') && w.includes('6 CPU'))).toBe(true);

    // Alternatives include reduced tolerance, larger pods, and waiting for active runs
    const kinds = res.alternatives.map((a) => a.kind);
    expect(kinds).toContain('reduce-tolerance');
    expect(kinds).toContain('larger-pods');
    expect(kinds).toContain('wait-active-runs');

    const tolAlt = res.alternatives.find((a) => a.kind === 'reduce-tolerance')!;
    expect(tolAlt.suggestedTolerance).toBe(2);
    expect(tolAlt.resultingPods).toBe(6);

    const largerAlt = res.alternatives.find((a) => a.kind === 'larger-pods')!;
    expect(largerAlt.suggestedMaxVUsPerPod).toBe(600);
    expect(largerAlt.resultingPods).toBe(6);
    expect(largerAlt.description).toContain('auto.maxVUsPerPod');
  });

  test('falls back to events-only when RBAC lacks nodes, pods -A, quotas, and limitRanges', async () => {
    const res = await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 4 }),
      runnerSpec: { resources: { requests: { cpu: '1', memory: '1Gi' } } },
      namespace: 'perf',
      capabilities: {
        canListNodes: false,
        canListAllPods: false,
        canReadResourceQuotas: false,
        canReadLimitRanges: false,
      },
      client: makeClient(),
      capacityCheck: 'auto',
      autoscaling: false,
    });

    expect(res.method).toBe('events-only');
    expect(res.fits).toBe(true);
    expect(res.shouldBlock).toBe(false);
    expect(res.warnings.some((w) => w.includes('FailedScheduling'))).toBe(true);
  });

  test('records per-call timings when a PhaseTimer is provided and passes active-pods fieldSelector', async () => {
    const timer = new PhaseTimer();
    const client = makeClient({ nodes: [makeNode({ name: 'n1', cpu: '4', memory: '8Gi' })] });
    await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 2 }),
      runnerSpec: { resources: { requests: { cpu: '1', memory: '1Gi' } } },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client,
      capacityCheck: 'auto',
      autoscaling: false,
      timer,
    });

    expect(client.listAllPods).toHaveBeenCalledWith(undefined, undefined, {
      fieldSelector: ACTIVE_PODS_FIELD_SELECTOR,
    });

    const labels = timer.getEntries().map((e) => e.label);
    expect(labels).toContain('k8s.capacity.listTestRuns');
    expect(labels).toContain('k8s.capacity.listNodes');
    expect(labels).toContain('k8s.capacity.listAllPods');
    expect(labels).toContain('k8s.capacity.listResourceQuotas');
    expect(labels).toContain('k8s.capacity.listLimitRanges');
  });

  test('fetchClusterCapacitySnapshot runs all 5 K8s capacity fetches concurrently and degrades node check on partial failure', async () => {
    const started: string[] = [];
    const resolvers: Record<string, () => void> = {};

    const defer = <T,>(name: string, value: T): Promise<T> => {
      started.push(name);
      return new Promise<T>((resolve) => {
        resolvers[name] = () => resolve(value);
      });
    };

    const node = makeNode({ name: 'n1', cpu: '4', memory: '8Gi' });
    const pod = makePod({ name: 'p1', nodeName: 'n1', cpu: '500m', memory: '512Mi' });

    const client: CapacityClientLike = {
      listTestRuns: jest.fn(() => defer('listTestRuns', [])),
      listNodes: jest.fn(() => defer('listNodes', [node])),
      listAllPods: jest.fn(() => defer('listAllPods', [pod])),
      listResourceQuotas: jest.fn(() => defer('listResourceQuotas', [])),
      listLimitRanges: jest.fn(() => defer('listLimitRanges', [])),
    };

    const snapshotPromise = fetchClusterCapacitySnapshot({
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client,
    });

    await Promise.resolve();

    // All 5 calls must be in flight simultaneously before any resolves
    expect(started).toEqual([
      'listTestRuns',
      'listNodes',
      'listAllPods',
      'listResourceQuotas',
      'listLimitRanges',
    ]);
    expect(client.listAllPods).toHaveBeenCalledWith(undefined, undefined, {
      fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed',
    });

    for (const resolve of Object.values(resolvers)) {
      resolve();
    }

    const snapshot = await snapshotPromise;
    expect(snapshot.nodes).toEqual([node]);
    expect(snapshot.allPods).toEqual([pod]);
    expect(snapshot.existingRuns).toEqual([]);
    expect(snapshot.quotas).toEqual([]);
    expect(snapshot.limitRanges).toEqual([]);

    // Partial failure: if listAllPods rejects while listNodes succeeds, degrade node check to null
    const failingPodsClient: CapacityClientLike = {
      listTestRuns: jest.fn(async () => []),
      listNodes: jest.fn(async () => [node]),
      listAllPods: jest.fn(async () => {
        throw new Error('pods forbidden');
      }),
      listResourceQuotas: jest.fn(async () => []),
      listLimitRanges: jest.fn(async () => []),
    };

    const degradedSnapshot = await fetchClusterCapacitySnapshot({
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: failingPodsClient,
    });
    expect(degradedSnapshot.nodes).toBeNull();
    expect(degradedSnapshot.allPods).toBeNull();
    expect(degradedSnapshot.quotas).toEqual([]);
    expect(degradedSnapshot.limitRanges).toEqual([]);
  });

  test('evaluateClusterCapacity uses prefetchedSnapshot without issuing duplicate K8s API calls', async () => {
    const nodes = [makeNode({ name: 'n1', cpu: '8', memory: '16Gi' })];
    const pods = [makePod({ name: 'p1', nodeName: 'n1', cpu: '1', memory: '1Gi' })];

    const prefetchClient = makeClient({ nodes, pods });
    const snapshot = await fetchClusterCapacitySnapshot({
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: prefetchClient,
    });

    const freshClient = makeClient();
    const res = await evaluateClusterCapacity({
      plan: makePlan({ parallelism: 3 }),
      runnerSpec: { resources: { requests: { cpu: '1', memory: '1Gi' } } },
      namespace: 'perf',
      capabilities: FULL_CAPS,
      client: freshClient,
      capacityCheck: 'auto',
      autoscaling: false,
      prefetchedSnapshot: snapshot,
    });

    expect(res.method).toBe('nodes+quotas');
    expect(res.fits).toBe(true);
    expect(res.eligibleNodeCount).toBe(1);
    expect(freshClient.listTestRuns).not.toHaveBeenCalled();
    expect(freshClient.listNodes).not.toHaveBeenCalled();
    expect(freshClient.listAllPods).not.toHaveBeenCalled();
    expect(freshClient.listResourceQuotas).not.toHaveBeenCalled();
    expect(freshClient.listLimitRanges).not.toHaveBeenCalled();
  });
});
