import { ExitCode } from '../errors';
import type { CapacityEvaluationResult } from '../smart/capacity';
import type { EfficiencyReport } from '../smart/types';
import {
  formatBytesToK8sMemory,
  formatDuration,
  formatMillisToK8sCpu,
} from '../units';
import { bold, cyan, dim, gray, green, red, yellow } from '../../ui/colors';
import { renderTable } from '../../ui/table';
import type { PlanRenderData, WaitResult } from './types';

function formatNumberSpaced(n: number): string {
  const rounded = Math.round(n);
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function formatDateYmd(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function formatSourceLine(data: PlanRenderData): string {
  const { plan, historySourceInfo } = data;
  let sourceLabel: string;

  switch (plan.source) {
    case 'explicit':
      sourceLabel = 'explicit (--iteration-duration)';
      break;
    case 'calibrated': {
      const dateStr = formatDateYmd(historySourceInfo?.recordedAt);
      sourceLabel = `calibration${dateStr ? ` ${dateStr}` : ''} (code-hash unchanged)`;
      break;
    }
    case 'learned': {
      const dateStr = formatDateYmd(historySourceInfo?.recordedAt);
      sourceLabel = `history${dateStr ? ` ${dateStr}` : ''}`;
      break;
    }
    default:
      sourceLabel = 'estimated (config default)';
      break;
  }

  return `Source: ${sourceLabel} · tolerance ${plan.tolerance} · QoS ${plan.qos}`;
}

function formatCapacityLine(capacity?: CapacityEvaluationResult | null): string | null {
  if (!capacity) return null;
  if (capacity.method === 'skipped') {
    return `Capacity: ${dim('skipped (capacityCheck=off)')}`;
  }
  if (capacity.method === 'events-only') {
    return `Capacity: ${yellow('post-deploy events only')} (no RBAC permissions for nodes/quotas)`;
  }

  const parts: string[] = [];
  if (capacity.method === 'nodes+quotas' || capacity.method === 'nodes') {
    const nodesOk =
      capacity.eligibleNodeCount > 0 &&
      capacity.singlePodFitsEligibleNode !== false &&
      (capacity.maxPodsFittable === null || capacity.maxPodsFittable >= capacity.requestedPods);
    parts.push(
      nodesOk
        ? `eligible nodes ${green('✔')} (${capacity.eligibleNodeCount})`
        : `eligible nodes ${capacity.shouldBlock ? red('✖') : yellow('⚠')}`,
    );
  }
  if (capacity.method === 'nodes+quotas' || capacity.method === 'quotas') {
    const quotaOk =
      capacity.quotaViolations.length === 0 && capacity.limitRangeViolations.length === 0;
    parts.push(quotaOk ? `quota ${green('✔')}` : `quota ${red('✖')}`);
  }

  return `Capacity: ${parts.join(' · ')}`;
}

/**
 * Renders the Smart v2 execution plan table matching §9.11.
 */
export function formatPlanTable(data: PlanRenderData): string {
  const { plan, capacity } = data;
  const lines: string[] = [];

  const headers = [
    'SCENARIO',
    'EXECUTOR',
    'PEAK TPS',
    'ITER AVG/P95',
    'PREALLOC',
    'MAXVUS',
    'WINDOW',
  ];

  const rows = plan.scenarios.map((scn) => {
    const tpsText =
      scn.peakTps !== null ? `${Math.round(scn.peakTps * 10) / 10}/s` : '-';
    const iterText = scn.durationMeasurement
      ? `${formatDuration(scn.durationMeasurement.avgSec)} / ${formatDuration(scn.durationMeasurement.p95Sec)}`
      : '-';
    const windowText = `${formatDuration(scn.window.startSec)} → ${formatDuration(scn.window.endSec)}`;

    return [
      scn.name,
      scn.executor,
      tpsText,
      iterText,
      formatNumberSpaced(scn.preAllocatedVUs),
      formatNumberSpaced(scn.maxVUs),
      windowText,
    ];
  });

  lines.push(
    renderTable(headers, rows, {
      align: ['left', 'left', 'right', 'right', 'right', 'right', 'left'],
    }),
  );

  if (plan.smartEnabled) {
    lines.push(formatSourceLine(data));
  }

  lines.push('');
  lines.push(
    `Concurrent peak: ${bold(formatNumberSpaced(plan.peakConcurrentMaxVUs))} VUs (${formatNumberSpaced(plan.peakConcurrentPreAllocatedVUs)} pre-allocated)`,
  );

  let runnerLine = `Runners: ${bold(String(plan.parallelism))} pod${plan.parallelism === 1 ? '' : 's'} × ${formatNumberSpaced(plan.vusPerPod)} VUs`;
  if (plan.podResources) {
    const mbPerVu = Math.round((plan.podResources.memoryPerVUBytes / (1024 * 1024)) * 10) / 10;
    const srcLabel =
      plan.podResources.memoryPerVUSource === 'calibrated'
        ? 'calibrated'
        : plan.podResources.memoryPerVUSource === 'learned'
          ? 'history'
          : 'config';
    const cpuPart = plan.podResources.requests.cpu
      ? `cpu ${plan.podResources.requests.cpu}/${plan.podResources.limits.cpu ?? plan.podResources.requests.cpu}, `
      : '';
    runnerLine += ` → ${cpuPart}mem ${plan.podResources.requests.memory}/${plan.podResources.limits.memory} (≈${mbPerVu} MB/VU ${srcLabel})`;
  }
  lines.push(runnerLine);

  const capLine = formatCapacityLine(capacity);
  if (capLine) {
    lines.push(capLine);
  }

  const allWarnings: string[] = [
    ...plan.warnings.map((w) => w.message),
    ...(capacity?.warnings ?? []),
    ...data.warnings,
  ];
  const uniqueWarnings = Array.from(new Set(allWarnings));

  if (uniqueWarnings.length > 0) {
    lines.push('Warnings:');
    for (const msg of uniqueWarnings) {
      lines.push(`  ${yellow('⚠')} ${msg}`);
    }
  }

  return lines.join('\n');
}

/**
 * Formats cluster capacity failure reasons and actionable alternatives matching §9.7.
 */
export function formatCapacityFailure(capacity: CapacityEvaluationResult): string {
  const lines: string[] = [];

  if (capacity.reasons.length > 0) {
    for (const reason of capacity.reasons) {
      lines.push(`${red('✖')} ${reason}`);
    }
  } else {
    const cpuPart =
      capacity.podRequestCpuMillis > 0
        ? ` × ${formatMillisToK8sCpu(capacity.podRequestCpuMillis)} CPU`
        : '';
    const memPart =
      capacity.podRequestMemoryBytes > 0
        ? ` / ${formatBytesToK8sMemory(capacity.podRequestMemoryBytes)} RAM`
        : '';
    const availText =
      capacity.maxPodsFittable !== null ? String(capacity.maxPodsFittable) : '0';
    lines.push(
      `${red('✖')} Plan requires ${capacity.requestedPods} pod${capacity.requestedPods === 1 ? '' : 's'}${cpuPart}${memPart}; available capacity is ${availText}.`,
    );
  }

  if (capacity.alternatives.length > 0) {
    lines.push('  Options:');
    capacity.alternatives.forEach((alt, idx) => {
      const letter = String.fromCharCode(97 + idx);
      lines.push(`   ${letter}) ${alt.description}`);
    });
  }

  return lines.join('\n');
}

/**
 * Formats post-run generator efficiency report matching §9.8.
 */
export function formatEfficiencyReport(
  report: EfficiencyReport,
  savedToHistory = false,
): string {
  const lines: string[] = [];
  lines.push(bold('Load generator efficiency'));

  const nameWidth = Math.max(
    'Global'.length,
    ...report.scenarios.map((s) => s.name.length),
  );

  lines.push(
    `  ${'Global'.padEnd(nameWidth)}  actual peak VUs ${formatNumberSpaced(report.globalPeakVUs)} / ${formatNumberSpaced(report.globalPlannedMaxVUs)} maxVUs (${Math.round(report.globalUtilizationPct)}%)`,
  );

  for (const scn of report.scenarios) {
    let statusBadge = '';
    if (scn.status === 'saturated') {
      statusBadge = ` ${red('✖ saturated')}`;
    } else if (scn.status === 'near_ceiling') {
      statusBadge = ` ${yellow('⚠ near ceiling')}`;
    }

    lines.push(
      `  ${scn.name.padEnd(nameWidth)}  maxVUs ${formatNumberSpaced(scn.plannedMaxVUs)} · est. VUs ~${formatNumberSpaced(scn.estimatedVUs)} (${Math.round(scn.utilizationPct)}%) · dropped ${formatNumberSpaced(scn.dropped)}${statusBadge}`,
    );
  }

  if (report.pods) {
    const cpuPart =
      report.pods.peakCpuPct !== undefined
        ? `peak CPU ${Math.round(report.pods.peakCpuPct)}%`
        : undefined;
    const memPart =
      report.pods.peakMemoryPct !== undefined
        ? `peak memory ${Math.round(report.pods.peakMemoryPct)}%`
        : undefined;
    const metricsText = [cpuPart, memPart].filter(Boolean).join(', ');
    const assessmentLabel =
      report.pods.assessment === 'oversized'
        ? 'oversized'
        : report.pods.assessment === 'constrained'
          ? 'constrained'
          : 'balanced';
    lines.push(`  Pods: ${metricsText}  → ${assessmentLabel}`);
  }

  if (report.diagnosis.category !== 'healthy') {
    const diagColor = report.diagnosis.reliable ? yellow : red;
    lines.push(`  Diagnosis: ${diagColor(report.diagnosis.summary)}`);
    for (const reason of report.diagnosis.reasons) {
      lines.push(`    - ${reason}`);
    }
  }

  if (report.recommendations.length > 0) {
    lines.push(`Recommendation: ${report.recommendations.join('; ')}`);
  }

  if (savedToHistory) {
    lines.push(gray('(saved to history; next k6ctl auto run will use it)'));
  }

  return lines.join('\n');
}

/**
 * Formats the final post-wait run summary matching §8.3.
 */
export function formatRunSummary(result: WaitResult): string {
  const lines: string[] = [];

  const icon =
    result.exitCode === ExitCode.OK
      ? green('✔')
      : result.exitCode === ExitCode.THRESHOLDS_FAILED ||
          result.exitCode === ExitCode.STOPPED ||
          result.exitCode === ExitCode.INTERRUPTED
        ? yellow('⚠')
        : red('✖');

  const durationText = formatDuration(Math.round(result.durationSec));
  const stageText = result.detached ? 'detached' : result.stage || result.result;
  lines.push(`${icon} ${bold(result.runName)}  ${stageText} in ${durationText}`);

  if (result.failureReason) {
    lines.push(`  Reason: ${red(result.failureReason)}`);
  }

  // Runners status
  if (result.runners.length > 0) {
    const okCount = result.runners.filter((r) => r.exitCode === ExitCode.OK).length;
    const total = Math.max(result.expectedParallelism, result.runners.length);
    const runnerColor = okCount === total ? green : red;
    lines.push(`  Runners: ${runnerColor(`${okCount}/${total} OK`)}`);

    const failedRunners = result.runners.filter((r) => r.exitCode !== ExitCode.OK);
    for (const r of failedRunners) {
      const reasonPart = r.oomKilled
        ? 'OOMKilled (exit 137)'
        : `exit ${r.exitCode}${r.reason ? ` (${r.reason})` : ''}`;
      lines.push(`    - ${r.podName}: ${red(reasonPart)}`);
    }
  } else if (!result.detached) {
    lines.push(`  Runners: 0/${result.expectedParallelism} reported`);
  }

  // Thresholds status (explicitly noting per-runner evaluation per §8.3)
  const failedThresholds = result.aggregated?.thresholdsFailed ?? [];
  if (result.exitCode === ExitCode.THRESHOLDS_FAILED || failedThresholds.length > 0) {
    lines.push(`  Thresholds: ${red('✖')} failed (evaluated independently per runner)`);
    for (const th of failedThresholds) {
      lines.push(`    - ${th}`);
    }
  } else if (result.exitCode === ExitCode.OK) {
    lines.push(`  Thresholds: ${green('✔')} (evaluated independently per runner)`);
  }

  // Log diagnostics
  if (result.logDiagnostics.length > 0) {
    lines.push(`  Log diagnostics:`);
    for (const diag of result.logDiagnostics) {
      const badge = diag.severity === 'error' ? red('✖') : yellow('⚠');
      lines.push(`    ${badge} ${diag.message} (x${diag.occurrences}) — ${diag.suggestion}`);
    }
  }

  // Dashboard URL
  if (result.dashboardUrl) {
    lines.push(`  Dashboard: ${cyan(result.dashboardUrl)}`);
  }

  // Efficiency report
  if (result.efficiency) {
    lines.push('');
    lines.push(formatEfficiencyReport(result.efficiency, Boolean(result.savedToHistory)));
  }

  // Cleanup / debugging hint
  if (!result.detached) {
    if (result.cleanedUp) {
      lines.push(dim(`  Cleanup: TestRun "${result.runName}" deleted (${result.cleanupPolicy}).`));
    } else if (result.exitCode !== ExitCode.OK) {
      lines.push(
        dim(
          `  Resources preserved (${result.cleanupPolicy}). Inspect logs with: k6ctl logs ${result.runName} -n ${result.namespace}`,
        ),
      );
    }
  }

  return lines.join('\n');
}
