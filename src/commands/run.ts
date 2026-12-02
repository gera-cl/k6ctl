import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { createDefaultKubernetesService } from '../services/kubernetes.service';
import { ScriptService } from '../services/script.service';
import { HooksService } from '../services/hooks.service';
import { loadK6Config } from '../utils/configLoader';
import { loadAndValidateEnv } from '../utils/env';
import logger, { setLogLevel } from '../utils/logger';
import { buildTestRunManifest, buildTestRunManifestWithVolumeClaim } from '../utils/testRunManifestBuilder';
import { saveLastRun } from '../utils/lastRunStore';
import { analyzeScript, MAX_ITERATION_DURATION } from '../utils/scenarioMetrics';
import { K6ScenarioMetrics } from "../types/script.types";
import type { HookContext } from '../services/hooks.service';

const DEFAULT_VUS_PER_POD = 200;

function listTestFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(fullPath);
    }
  }
  return results;
}

function promptSelection(files: string[], dir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    console.log('\nAvailable test scripts:');
    files.forEach((file, i) => {
      const relative = path.relative(dir, file);
      console.log(`  [${String(i + 1).padStart(2)}] ${relative}`);
    });

    console.log('');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`Select a test (1-${files.length}): `, answer => {
      rl.close();
      const index = parseInt(answer.trim(), 10) - 1;
      if (isNaN(index) || index < 0 || index >= files.length) {
        reject(new Error(`Invalid selection: "${answer}"`));
      } else {
        resolve(files[index]);
      }
    });
  });
}

interface RunOptions {
  config: string;
  namespace?: string;
  parallelism?: number;
  verbose?: boolean;
  dir: string;
  smart?: boolean;
  defaultVusPerPod?: number;
  maxIterationDuration?: number;
  skipHooks?: boolean;
  skipPreHooks?: boolean;
}

export async function runTest(scriptPath: string, options: RunOptions) {
  if (options.verbose) setLogLevel('debug');

  if (!scriptPath) {
    const files = listTestFiles(options.dir);
    if (files.length === 0) {
      logger.error(`No .js test files found in ${options.dir}`);
      process.exit(1);
    }
    try {
      scriptPath = await promptSelection(files, options.dir);
    } catch (error) {
      logger.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }

  logger.debug(`Running k6 test: ${scriptPath}`);
  logger.debug(`Using config: ${JSON.stringify(options.config, null, 2)}`);

  try {
    // Initialize services
    const scriptService = new ScriptService();
    const kubernetesService = createDefaultKubernetesService();
    const hooksService = new HooksService();

    // Load config
    const config = loadK6Config(options.config);

    // Load environment variables
    let envVars;
    try {
      envVars = loadAndValidateEnv();
    } catch (error) {
      logger.warn("Warning: no environment variables loaded, continuing anyway.");
      logger.debug(`Error loading environment variables: ${error instanceof Error ? error.message : String(error)}`);
    }

    // Build hook context (testRunName will be set after test creation)
    const hookContext: HookContext = {
      scriptPath,
      namespace: config.namespace,
      parallelism: config.parallelism,
      phase: 'preRun',
    };

    // === PRE-RUN HOOKS ===
    if (!options.skipHooks && !options.skipPreHooks && config.hooks.preRun.length > 0) {
      logger.info('Executing pre-run hooks...');
      const results = await hooksService.executeHooks(config.hooks.preRun, hookContext);
      const failed = results.filter(r => !r.success);
      if (failed.length > 0) {
        logger.warn(`${failed.length} pre-run hook(s) failed (continueOnError=true)`);
      }
    }

    // Load test script (with environment variables for k6 archive)
      let archive = await scriptService.archiveTest(scriptPath, undefined, envVars);


      // Analyze script if smart option is enabled
      if (options.smart) {
        logger.info(`Analyzing script: ${scriptPath}`);
        if (!options.defaultVusPerPod) {
          options.defaultVusPerPod = DEFAULT_VUS_PER_POD;
        }
        if (!options.maxIterationDuration) {
          options.maxIterationDuration = MAX_ITERATION_DURATION;
        }
        const inspectResult = await scriptService.inspectScript(scriptPath, envVars);
        const scenarioMetrics: K6ScenarioMetrics[] = await analyzeScript(inspectResult);
        if (scenarioMetrics.length === 0) {
          logger.warn('No supported scenarios found (ramping-arrival-rate, constant-arrival-rate). Running test without smart adjustments.');
        } else {
          const estimatedTotalIterations = scenarioMetrics.reduce((sum, metrics) => sum + metrics.totalIterations, 0);
          const totalRecommendedMaxVUs = scenarioMetrics.reduce((sum, metrics) => sum + metrics.recommendedMaxVUs, 0);
          const parallelism = Math.ceil(totalRecommendedMaxVUs / (options.defaultVusPerPod)) || 1;
          const peakTps = scenarioMetrics.reduce((max, metrics) => Math.max(max, metrics.peakTps), 0);

          config.parallelism = parallelism;

          logger.info(`Total recommendedMaxVUs: ${Math.ceil(totalRecommendedMaxVUs)} 
          based on scenario analysis and --max-iteration-duration=${(options.maxIterationDuration)} seconds
          per iteration assumption with a safety factor of 1.2 applied to account for variability in iteration duration and ensure we have enough VUs 
          to meet the target TPS. This is an estimate and actual resource needs may vary based on the specific workload and environment.
          Consider monitoring the test run and adjusting resources as needed.`);

          logger.info(`Calculated parallelism: ${parallelism} (based on --default-vus-per-pod=${(options.defaultVusPerPod)})`);
          logger.info(`Peak TPS: ${peakTps.toFixed(2)}`);
          logger.info(`Estimated Total Iterations: ${Math.round(estimatedTotalIterations)}`);
          logger.info(`Using --max-iteration-duration=${(options.maxIterationDuration)} seconds`);
          logger.info(`Using safety factor of 1.2 to calculate recommended VUs.`);
          logger.info(`Using --default-vus-per-pod=${(options.defaultVusPerPod)} to calculate parallelism.`);

          // Extract, modify, and recompress the archive
          archive = await scriptService.extractModifyAndRecompress(archive, scenarioMetrics);
        }
      } else {
        logger.info('Smart scenario analysis is disabled. Running test without previous analysis.');
      }

      if (archive.archiveSize > 1024 * 1024) {
        // Volume flow
        logger.info(`Test script archive size (${(archive.archiveSize / (1024 * 1024)).toFixed(2)} MB) exceeds 1 MB, using volume flow.`);

        const volumeClaimResult = await kubernetesService.createPVCWithArchive(archive, config.namespace);
        const testRunManifest = buildTestRunManifestWithVolumeClaim(volumeClaimResult, config, envVars);
        await kubernetesService.createTestRun(testRunManifest);

        await saveLastRun({
          testRunName: testRunManifest.metadata.name,
          namespace: testRunManifest.metadata.namespace,
          volumeClaimName: volumeClaimResult.volumeClaimName,
          scriptPath,
          createdAt: new Date().toISOString(),
        });
        logger.info(`Last run saved: ${testRunManifest.metadata.name} (namespace: ${testRunManifest.metadata.namespace})`);
        return;
      }

      // Create configmap for test script
      const configMap = await kubernetesService.createConfigMap(archive, config.namespace);

      // Build testrun
      const testRunManifest = buildTestRunManifest(configMap, archive, config, envVars);

      // Create testrun resource
      const testRunResult = await kubernetesService.createTestRun(testRunManifest);

      // Persist last run state for use by logs/status/delete commands
      await saveLastRun({
        testRunName: testRunManifest.metadata.name,
        namespace: testRunManifest.metadata.namespace,
        configMapName: configMap.configMapName,
        scriptPath,
        createdAt: new Date().toISOString(),
      });
      logger.info(`Last run saved: ${testRunManifest.metadata.name} (namespace: ${testRunManifest.metadata.namespace})`);

  } catch (error) {
    logger.error(`Error running test: ${error instanceof Error ? error.message : String(error)}`);
  }
}
