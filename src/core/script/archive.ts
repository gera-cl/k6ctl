import crypto from 'node:crypto';
import { existsSync, promises as fs, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import type { PhaseTimer } from '../../ui/timing';
import { ScriptError } from '../errors';
import { sanitizeK8sLabel } from '../units';
import { inspectScript, runK6Archive } from './exec';
import { computeDeterministicArchiveHashes, detectScriptSourceSignals } from './hash';
import type { ArchiveInfo, K6InspectResult, K6ScenarioConfig } from './types';
import { generateWrapperSource, type SummaryMode } from './wrapper';

export interface BuildScriptArchiveOptions {
  binary?: string;
  outputDir?: string;
  envAtBuild?: Record<string, string>;
  wrapSummary?: boolean;
  summaryMode?: SummaryMode;
  inspectResult?: K6InspectResult;
  calibrateScenarios?: Record<string, K6ScenarioConfig>;
  metadataModifier?: (metadata: Record<string, unknown>) => void;
  timer?: PhaseTimer;
}

function collectScenarioNamesAndExecs(
  inspect?: K6InspectResult,
  calibrateScenarios?: Record<string, K6ScenarioConfig>,
): { scenarioNames: string[]; execFunctions: string[] } {
  const scenarioNames = new Set<string>();
  const execFunctions = new Set<string>();

  const sources = [inspect?.scenarios, calibrateScenarios];
  for (const map of sources) {
    if (!map) continue;
    for (const [name, scn] of Object.entries(map)) {
      scenarioNames.add(name);
      if (scn && typeof scn.exec === 'string' && scn.exec.trim().length > 0 && scn.exec !== 'default') {
        execFunctions.add(scn.exec.trim());
      }
    }
  }

  if (scenarioNames.size === 0) {
    scenarioNames.add('default');
  }

  return {
    scenarioNames: Array.from(scenarioNames),
    execFunctions: Array.from(execFunctions),
  };
}

function orderArchiveEntries(entries: string[]): string[] {
  // Put metadata.json and data first so hardlinks under file/ resolve against data reliably
  const priority = new Map<string, number>([
    ['metadata.json', 0],
    ['data', 1],
  ]);

  return entries.slice().sort((a, b) => {
    const pa = priority.get(a) ?? 10;
    const pb = priority.get(b) ?? 10;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
}

export async function buildScriptArchive(
  scriptPath: string,
  opts: BuildScriptArchiveOptions = {},
): Promise<ArchiveInfo> {
  const absScriptPath = path.resolve(scriptPath);
  if (!existsSync(absScriptPath)) {
    throw new ScriptError(`Script file not found: "${scriptPath}"`);
  }

  const outDir = opts.outputDir ? path.resolve(opts.outputDir) : os.tmpdir();
  if (!existsSync(outDir)) {
    throw new ScriptError(`Output directory does not exist: "${outDir}"`);
  }

  const binary = opts.binary ?? 'k6';
  const signals = await detectScriptSourceSignals(absScriptPath);
  const needsWrapper = Boolean(opts.wrapSummary || opts.calibrateScenarios);

  let wrapperPath: string | null = null;
  let wrapperFilename: string | undefined;

  try {
    let archiveInputPath = absScriptPath;

    if (needsWrapper) {
      let inspect = opts.inspectResult;
      if (!inspect) {
        inspect = await inspectScript(absScriptPath, {
          binary,
          envAtBuild: opts.envAtBuild,
        });
      }

      const { scenarioNames, execFunctions } = collectScenarioNamesAndExecs(
        inspect,
        opts.calibrateScenarios,
      );

      // Include any extra exported functions referenced by scenarios
      const wrapperSource = generateWrapperSource({
        importPath: `./${path.basename(absScriptPath)}`,
        scenarioNames,
        execFunctions,
        hasDefault: signals.hasDefaultExport,
        hasSetup: signals.hasSetup,
        hasTeardown: signals.hasTeardown,
        hasHandleSummary: signals.hasHandleSummary,
        summaryMode: opts.summaryMode ?? 'full',
        calibrateScenarios: opts.calibrateScenarios,
      });

      wrapperFilename = `.k6ctl-wrap-${crypto.randomBytes(6).toString('hex')}.js`;
      wrapperPath = path.join(path.dirname(absScriptPath), wrapperFilename);
      await fs.writeFile(wrapperPath, wrapperSource, 'utf8');
      archiveInputPath = wrapperPath;
    }

    const baseName = sanitizeK8sLabel(path.parse(absScriptPath).name, 32);
    const archiveFilename = `archive-${baseName}-${crypto.randomBytes(4).toString('hex')}.tar`;
    const archivePath = path.join(outDir, archiveFilename);

    const runArchive = () =>
      runK6Archive(archiveInputPath, archivePath, {
        binary,
        envAtBuild: opts.envAtBuild,
      });
    if (opts.timer) {
      await opts.timer.measure('script.archive.k6Archive', runArchive);
    } else {
      await runArchive();
    }

    const extractAndHash = async (): Promise<{ codeHash: string; optionsHash: string }> => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'k6ctl-archive-'));
      const extractDir = path.join(tempRoot, 'extracted');

      try {
        await fs.mkdir(extractDir, { recursive: true });
        await tar.x({
          file: archivePath,
          cwd: extractDir,
        });

        const hashes = await computeDeterministicArchiveHashes(extractDir, {
          wrapperFilename,
        });

        const hasEnvAtBuild = Boolean(opts.envAtBuild && Object.keys(opts.envAtBuild).length > 0);
        if (opts.metadataModifier || hasEnvAtBuild) {
          const metadataPath = path.join(extractDir, 'metadata.json');
          const raw = await fs.readFile(metadataPath, 'utf8');
          const metadata = JSON.parse(raw) as Record<string, unknown>;

          // Sanitize build-time env vars so secrets/env never leak into ConfigMap/PVC (§10)
          if (hasEnvAtBuild) {
            metadata.env = {};
          }

          if (opts.metadataModifier) {
            opts.metadataModifier(metadata);
          }

          await fs.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');

          // Recompress ALL top-level entries dynamically (fix B14: preserves https/, file/, data, etc.)
          const entries = orderArchiveEntries(await fs.readdir(extractDir));
          await tar.c(
            {
              file: archivePath,
              cwd: extractDir,
              preservePaths: false,
            },
            entries,
          );
        }

        return hashes;
      } finally {
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    };

    const { codeHash, optionsHash } = opts.timer
      ? await opts.timer.measure('script.archive.extractAndHash', extractAndHash)
      : await extractAndHash();

    const archiveSize = statSync(archivePath).size;

    return {
      archivePath,
      archiveFilename,
      archiveSize,
      scriptPath: absScriptPath,
      scriptFilename: path.basename(absScriptPath),
      codeHash,
      optionsHash,
      hasSetup: signals.hasSetup,
      hasTeardown: signals.hasTeardown,
      usesOpenWithoutSharedArray: signals.usesOpenWithoutSharedArray,
    };
  } finally {
    if (wrapperPath) {
      await fs.rm(wrapperPath, { force: true }).catch(() => undefined);
    }
  }
}
