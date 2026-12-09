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
        `${scnPlan.name}: reducir maxVUs a ${recommendedMaxVUs} (utilización estimada ${utilizationPct}%).`,
      );
    }
    if (recommendedTolerance !== undefined) {
      recommendations.push(
        `${scnPlan.name}: aumentar --tolerance a ${recommendedTolerance} (${dropped > 0 ? `${dropped} iteraciones descartadas` : `utilización ${utilizationPct}% cerca del techo`}).`,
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
      reasons.push(`Pods con OOMKilled: ${oomPods.join(', ')}.`);
    }
    if (highCpu && pods?.peakCpuPct !== undefined) {
      reasons.push(`CPU pico de pods en ${pods.peakCpuPct}% (posible throttling CFS).`);
    }
    if (highMem && pods?.peakMemoryPct !== undefined) {
      reasons.push(`Memoria pico de pods en ${pods.peakMemoryPct}% (riesgo de OOM).`);
    }
    if (hasDropped) {
      reasons.push(`Se descartaron ${aggregated.totalDropped} iteraciones.`);
    }

    diagnosis = {
      category: 'generator_bottleneck',
      reliable: false,
      summary: 'Cuello de botella en el generador de carga (resultado no confiable).',
      reasons,
    };

    if (hasOom || highMem) {
      recommendations.push(
        'Aumentar memoria de los runners, activar discardResponseBodies o reducir smart.maxVUsPerPod.',
      );
    }
    if (highCpu) {
      recommendations.push(
        'Aumentar CPU de los runners o incrementar parallelism para evitar throttling del generador.',
      );
    }
  } else if (hasDegradation) {
    const reasons = degradedScenarios.map(
      (d) =>
        `Escenario "${d.name}": duración media ${d.measuredSec}s frente a línea base ${d.baselineSec}s (${d.ratio}x).`,
    );
    if (pods?.peakCpuPct !== undefined) {
      reasons.push(`CPU pico de los generadores baja (${pods.peakCpuPct}%).`);
    }
    if (hasDropped) {
      reasons.push(
        `Se descartaron ${aggregated.totalDropped} iteraciones al alcanzar maxVUs durante la degradación.`,
      );
    }

    diagnosis = {
      category: 'sut_degradation',
      reliable: true,
      summary: 'Degradación del SUT detectada con generadores saludables (resultado válido).',
      reasons,
    };
  } else if (hasDropped) {
    diagnosis = {
      category: 'insufficient_vus',
      reliable: false,
      summary: 'maxVUs insuficiente: k6 descartó iteraciones con pods saludables.',
      reasons: [`Total de iteraciones descartadas: ${aggregated.totalDropped}.`],
    };
  } else {
    diagnosis = {
      category: 'healthy',
      reliable: true,
      summary: 'Ejecución saludable sin cuellos de botella ni iteraciones descartadas.',
      reasons: [],
    };
  }

  if (pods?.assessment === 'oversized') {
    recommendations.push(
      `Pods sobredimensionados (CPU pico ${pods.peakCpuPct ?? 'n/a'}%, memoria pico ${pods.peakMemoryPct ?? 'n/a'}%): considerar reducir recursos o parallelism.`,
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
