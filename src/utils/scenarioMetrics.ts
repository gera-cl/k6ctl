import logger from './logger';
import { K6StageMetrics, K6ScenarioOptions, K6ScenarioMetrics, K6InspectResult } from '../types/script.types';

export const MAX_ITERATION_DURATION = 30;

export async function analyzeScript(inspectResult: K6InspectResult): Promise<K6ScenarioMetrics[]> {
  if (!inspectResult.scenarios) {
    logger.info('No scenarios found in the script. Smart analysis cannot be performed.');
    return [];
  }
  return Object.entries(inspectResult.scenarios)
    .map(([name, scenario]) => calculateScenarioMetrics(name, scenario))
    .filter((m): m is K6ScenarioMetrics => m !== null);
}

export function calculateScenarioMetrics(
  name: string,
  scenario: K6ScenarioOptions,
  avgIterationDurationSeconds: number = MAX_ITERATION_DURATION,
  safetyFactor: number = 1.2
): K6ScenarioMetrics | null {
  switch (scenario.executor) {
    case 'ramping-arrival-rate':
      return calculateRampingArrivalRateMetrics(name, scenario, avgIterationDurationSeconds, safetyFactor);
    case 'constant-arrival-rate':
      return calculateConstantArrivalRateMetrics(name, scenario, avgIterationDurationSeconds, safetyFactor);
    default:
      return null;
  }
}

function calculateRampingArrivalRateMetrics(
  name: string,
  scenario: K6ScenarioOptions,
  avgIterationDurationSeconds: number,
  safetyFactor: number
): K6ScenarioMetrics | null {
  if (!scenario.stages || scenario.stages.length === 0) {
    return null;
  }
  const timeUnitSeconds = parseTimeUnitToSeconds(scenario.timeUnit);
  let previousRate = scenario.startRate ?? 0;
  let peakTps = previousRate / timeUnitSeconds;
  let totalIterations = 0;
  const stageMetrics: K6StageMetrics[] = scenario.stages.map((stage, index) => {
    const durationSeconds = parseDurationToSeconds(stage.duration);
    const fromTps = previousRate / timeUnitSeconds;
    const toTps = stage.target / timeUnitSeconds;
    const avgTps = (fromTps + toTps) / 2;
    const estimatedIterations = avgTps * durationSeconds;
    totalIterations += estimatedIterations;
    peakTps = Math.max(peakTps, toTps);
    const requiredVUsAtTarget = toTps * avgIterationDurationSeconds;
    const recommendedVUsAtTarget = requiredVUsAtTarget * safetyFactor;
    previousRate = stage.target;
    return {
      stageIndex: index + 1,
      duration: stage.duration,
      durationSeconds,
      fromTps,
      toTps,
      avgTps,
      estimatedIterations,
      requiredVUsAtTarget,
      recommendedVUsAtTarget,
    };
  });
  const requiredMaxVUs = peakTps * avgIterationDurationSeconds;
  const recommendedMaxVUs = requiredMaxVUs * safetyFactor;
  return {
    name,
    peakTps,
    totalIterations,
    requiredMaxVUs,
    recommendedMaxVUs,
    stageMetrics,
  };
}

function calculateConstantArrivalRateMetrics(
  name: string,
  scenario: K6ScenarioOptions,
  avgIterationDurationSeconds: number,
  safetyFactor: number
): K6ScenarioMetrics | null {
  if (scenario.rate == null || !scenario.duration) {
    return null;
  }
  const timeUnitSeconds = parseTimeUnitToSeconds(scenario.timeUnit);
  const tps = scenario.rate / timeUnitSeconds;
  const durationSeconds = parseDurationToSeconds(scenario.duration);
  const totalIterations = tps * durationSeconds;
  const requiredMaxVUs = tps * avgIterationDurationSeconds;
  const recommendedMaxVUs = requiredMaxVUs * safetyFactor;
  return {
    name,
    peakTps: tps,
    totalIterations,
    requiredMaxVUs,
    recommendedMaxVUs,
    stageMetrics: [
      {
        stageIndex: 1,
        duration: scenario.duration,
        durationSeconds,
        fromTps: tps,
        toTps: tps,
        avgTps: tps,
        estimatedIterations: totalIterations,
        requiredVUsAtTarget: requiredMaxVUs,
        recommendedVUsAtTarget: recommendedMaxVUs,
      },
    ],
  };
}

export function parseDurationToSeconds(duration: string): number {
  const regex = /(\d+)(ms|s|m|h)/g;
  let match: RegExpExecArray | null;
  let totalMs = 0;
  while ((match = regex.exec(duration)) !== null) {
    const value = Number(match[1]);
    const unit = match[2];
    switch (unit) {
      case 'h':
        totalMs += value * 60 * 60 * 1000;
        break;
      case 'm':
        totalMs += value * 60 * 1000;
        break;
      case 's':
        totalMs += value * 1000;
        break;
      case 'ms':
        totalMs += value;
        break;
      default:
        throw new Error(`Unsupported duration unit: ${unit}`);
    }
  }
  if (totalMs === 0) {
    throw new Error(`Invalid duration format: ${duration}`);
  }
  return totalMs / 1000;
}

export function parseTimeUnitToSeconds(timeUnit?: string): number {
  if (!timeUnit) return 1;
  return parseDurationToSeconds(timeUnit);
}
