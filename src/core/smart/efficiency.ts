import type {
  BuildEfficiencyReportInput,
  DurationMeasurement,
  EfficiencyPodSummary,
  EfficiencyReport,
  PodMetricSample,
  RunDiagnosis,
  ScenarioEfficiency,
} from './types';

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function summarizePods(podMetrics?: PodMetricSample[]): EfficiencyPodSummary | null {
  if (!podMetrics || podMetrics.length === 0) {
    return null;
  }

  let peakCpuPct: number | undefined;
  let peakMemoryPct: number | undefined;

  for (const sample of podMetrics) {
    const cpuDenom = sample.cpuLimitCores ?? sample.cpuRequestCores;
    if (sample.peakCpuCores !== undefined && cpuDenom && cpuDenom > 0) {
      const pct = (sample.peakCpuCores / cpuDenom) * 100;
      peakCpuPct = peakCpuPct === undefined ? pct : Math.max(peakCpuPct, pct);
    }

    const memDenom = sample.memoryLimitBytes ?? sample.memoryRequestBytes;
    if (sample.peakMemoryBytes !== undefined && memDenom && memDenom > 0) {
      const pct = (sample.peakMemoryBytes / memDenom) * 100;
      peakMemoryPct = peakMemoryPct === undefined ? pct : Math.max(peakMemoryPct, pct);
    }
  }

  if (peakCpuPct === undefined && peakMemoryPct === undefined) {
    return null;
  }

  const roundedCpu = peakCpuPct !== undefined ? round1(peakCpuPct) : undefined;
  const roundedMem = peakMemoryPct !== undefined ? round1(peakMemoryPct) : undefined;

  let assessment: EfficiencyPodSummary['assessment'] = 'balanced';
  if ((roundedCpu ?? 0) >= 85 || (roundedMem ?? 0) >= 85) {
    assessment = 'constrained';
  } else if ((roundedCpu ?? 0) < 50 && (roundedMem ?? 0) < 60) {
    assessment = 'oversized';
  }

  return {
    ...(roundedCpu !== undefined ? { peakCpuPct: roundedCpu } : {}),
    ...(roundedMem !== undefined ? { peakMemoryPct: roundedMem } : {}),
    assessment,
  };
}

/**
 * Produces post-run load generator efficiency metrics, root-cause diagnosis
 * (SUT degradation vs load-generator bottleneck), and actionable recommendations (§9.8).
 */
export function buildEfficiencyReport(input: BuildEfficiencyReportInput): EfficiencyReport {
  const { plan, aggregated, podMetrics, baseline, oomPods = [] } = input;

  const globalPeakVUs = aggregated.peakVUs;
  const globalPlannedMaxVUs = plan.peakConcurrentMaxVUs;
  const globalUtilizationPct =
    globalPlannedMaxVUs > 0 ? round1((globalPeakVUs / globalPlannedMaxVUs) * 100) : 0;

  const scenarios: ScenarioEfficiency[] = [];
  const recommendations: string[] = [];
  const degradedScenarios: Array<{ name: string; measuredSec: number; baselineSec: number; ratio: number }> = [];

  for (const scnPlan of plan.scenarios) {
    const agg = aggregated.scenarios[scnPlan.name];
    const estimatedVUs = agg ? round1(agg.estimatedVUs) : 0;
    const utilizationPct =
      scnPlan.maxVUs > 0 ? round1((estimatedVUs / scnPlan.maxVUs) * 100) : 0;
    const dropped = agg?.dropped ?? 0;
    const iterations = agg?.iterations ?? 0;

    let status: ScenarioEfficiency['status'] = 'optimal';
    let recommendedMaxVUs: number | undefined;
    let recommendedTolerance: number | undefined;

    if (dropped > 0) {
      status = 'saturated';
      if (scnPlan.isArrivalRate) {
        recommendedTolerance = Math.max(plan.tolerance + 1, Math.ceil(plan.tolerance * 1.35));
      }
    } else if (utilizationPct >= 85) {
      status = 'near_ceiling';
      if (scnPlan.isArrivalRate) {
        recommendedTolerance = Math.max(plan.tolerance + 1, Math.ceil(plan.tolerance * 1.35));
      }
    } else if (scnPlan.isArrivalRate && utilizationPct < 35 && estimatedVUs > 0) {
      status = 'underutilized';
      const targetMax = Math.ceil(estimatedVUs * plan.safetyFactor * 1.5);
      const rounded = Math.max(
        plan.parallelism,
        Math.ceil(targetMax / plan.parallelism) * plan.parallelism,
      );
      if (rounded < scnPlan.maxVUs) {
        recommendedMaxVUs = rounded;
      }
    }

    // Compare measured iteration duration against baseline (explicit baseline or calibrated/learned plan measurement)
    const refBaseline: DurationMeasurement | undefined =
      baseline?.[scnPlan.name] ??
      (scnPlan.durationMeasurement &&
      (scnPlan.durationMeasurement.source === 'calibrated' ||
        scnPlan.durationMeasurement.source === 'learned')
        ? scnPlan.durationMeasurement
        : undefined);

    if (refBaseline && agg?.iter && refBaseline.avgSec > 0) {
      const measuredAvgSec = agg.iter.avgMs / 1000;
      const measuredP95Sec = agg.iter.p95Ms / 1000;
      const avgRatio = measuredAvgSec / refBaseline.avgSec;
      const p95Ratio = refBaseline.p95Sec > 0 ? measuredP95Sec / refBaseline.p95Sec : avgRatio;
      const ratio = Math.max(avgRatio, p95Ratio);
      if (ratio >= 1.3) {
        degradedScenarios.push({
          name: scnPlan.name,
          measuredSec: round1(measuredAvgSec),
          baselineSec: round1(refBaseline.avgSec),
          ratio: round1(ratio),
        });
      }
    }

    scenarios.push({
      name: scnPlan.name,
      plannedMaxVUs: scnPlan.maxVUs,
      plannedPreAllocatedVUs: scnPlan.preAllocatedVUs,
      estimatedVUs,
      utilizationPct,
      iterations,
      dropped,
      status,
      ...(recommendedMaxVUs !== undefined ? { recommendedMaxVUs } : {}),
      ...(recommendedTolerance !== undefined ? { recommendedTolerance } : {}),
    });

    if (recommendedMaxVUs !== undefined) {
      recommendations.push(
        `${scnPlan.name}: reduce maxVUs to ${recommendedMaxVUs} (estimated utilization ${utilizationPct}%).`,
      );
    }
    if (recommendedTolerance !== undefined) {
      recommendations.push(
        `${scnPlan.name}: increase --tolerance to ${recommendedTolerance} (${dropped > 0 ? `${dropped} dropped iterations` : `${utilizationPct}% utilization near ceiling`}).`,
      );
    }
  }

  const pods = summarizePods(podMetrics);
  const hasOom = oomPods.length > 0;
  const highCpu = (pods?.peakCpuPct ?? 0) >= 85;
  const highMem = (pods?.peakMemoryPct ?? 0) >= 85;
  const hasDropped = aggregated.totalDropped > 0;
  const hasDegradation = degradedScenarios.length > 0;

  let diagnosis: RunDiagnosis;

  if (hasOom || highCpu || highMem) {
    const reasons: string[] = [];
    if (hasOom) {
      reasons.push(`Pods OOMKilled: ${oomPods.join(', ')}.`);
    }
    if (highCpu && pods?.peakCpuPct !== undefined) {
      reasons.push(`Peak pod CPU at ${pods.peakCpuPct}% (possible CFS throttling).`);
    }
    if (highMem && pods?.peakMemoryPct !== undefined) {
      reasons.push(`Peak pod memory at ${pods.peakMemoryPct}% (OOM risk).`);
    }
    if (hasDropped) {
      reasons.push(`${aggregated.totalDropped} iterations dropped.`);
    }

    diagnosis = {
      category: 'generator_bottleneck',
      reliable: false,
      summary: 'Load generator bottleneck detected (unreliable result).',
      reasons,
    };

    if (hasOom || highMem) {
      recommendations.push(
        'Increase runner memory, enable discardResponseBodies, or reduce auto.maxVUsPerPod.',
      );
    }
    if (highCpu) {
      recommendations.push(
        'Increase runner CPU or parallelism to avoid generator throttling.',
      );
    }
  } else if (hasDegradation) {
    const reasons = degradedScenarios.map(
      (d) =>
        `Scenario "${d.name}": average duration ${d.measuredSec}s vs baseline ${d.baselineSec}s (${d.ratio}x).`,
    );
    if (pods?.peakCpuPct !== undefined) {
      reasons.push(`Low peak generator CPU (${pods.peakCpuPct}%).`);
    }
    if (hasDropped) {
      reasons.push(
        `${aggregated.totalDropped} iterations dropped after hitting maxVUs during degradation.`,
      );
    }

    diagnosis = {
      category: 'sut_degradation',
      reliable: true,
      summary: 'SUT degradation detected with healthy generators (valid result).',
      reasons,
    };
  } else if (hasDropped) {
    diagnosis = {
      category: 'insufficient_vus',
      reliable: false,
      summary: 'Insufficient maxVUs: k6 dropped iterations with healthy pods.',
      reasons: [`Total dropped iterations: ${aggregated.totalDropped}.`],
    };
  } else {
    diagnosis = {
      category: 'healthy',
      reliable: true,
      summary: 'Healthy run with no bottlenecks or dropped iterations.',
      reasons: [],
    };
  }

  if (pods?.assessment === 'oversized') {
    recommendations.push(
      `Oversized pods (peak CPU ${pods.peakCpuPct ?? 'n/a'}%, peak memory ${pods.peakMemoryPct ?? 'n/a'}%): consider reducing resources or parallelism.`,
    );
  }

  return {
    globalPeakVUs,
    globalPlannedMaxVUs,
    globalUtilizationPct,
    scenarios,
    pods,
    diagnosis,
    recommendations,
  };
}
