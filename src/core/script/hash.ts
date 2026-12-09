import crypto from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { ScriptError } from '../errors';
import type { ScriptSourceSignals } from './types';

const ARCHIVE_CONTENT_DIRS = ['file', 'https', 'http', 'scripts', 'files'] as const;
const HASH_HEX_LENGTH = 12;

export interface ComputeArchiveHashesOptions {
  /** Basename of a synthetic wrapper file to exclude from codeHash calculation. */
  wrapperFilename?: string;
}

export interface DeterministicArchiveHashes {
  codeHash: string;
  optionsHash: string;
}

/**
 * Serializes any JSON-compatible value with object keys sorted recursively.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalizeJson(val)}`);
  }
  return `{${pairs.join(',')}}`;
}

function sha256Short(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, HASH_HEX_LENGTH);
}

function fileUriToPosixPath(uri: unknown): string | null {
  if (typeof uri !== 'string' || uri.trim().length === 0) {
    return null;
  }
  const trimmed = uri.trim();
  if (trimmed.startsWith('file://')) {
    try {
      const parsed = new URL(trimmed);
      return decodeURIComponent(parsed.pathname).replace(/\\/g, '/');
    } catch {
      const stripped = trimmed.slice('file://'.length);
      try {
        return decodeURIComponent(stripped).replace(/\\/g, '/');
      } catch {
        return stripped.replace(/\\/g, '/');
      }
    }
  }
  if (trimmed.startsWith('/')) {
    return trimmed.replace(/\\/g, '/');
  }
  return null;
}

function normalizeFileEntryKey(relFromFileDir: string, pwdPosix: string | null): string {
  const posixRel = relFromFileDir.split(path.sep).join('/');
  const absPosix = posixRel.startsWith('/') ? posixRel : `/${posixRel}`;
  if (pwdPosix) {
    const relative = path.posix.relative(pwdPosix, absPosix);
    return `file:${relative}`;
  }
  return `file:${posixRel}`;
}

async function collectFilesRecursively(dirPath: string): Promise<string[]> {
  const results: string[] = [];
  if (!existsSync(dirPath)) {
    return results;
  }
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectFilesRecursively(fullPath);
      results.push(...nested);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      results.push(fullPath);
    }
  }
  return results;
}

export async function computeDeterministicArchiveHashes(
  extractedDir: string,
  opts: ComputeArchiveHashesOptions = {},
): Promise<DeterministicArchiveHashes> {
  const metadataPath = path.join(extractedDir, 'metadata.json');
  if (!existsSync(metadataPath)) {
    throw new ScriptError(`metadata.json not found in extracted archive directory: "${extractedDir}"`);
  }

  let metadata: Record<string, unknown>;
  try {
    const raw = await fs.readFile(metadataPath, 'utf8');
    metadata = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw new ScriptError(`Failed to parse metadata.json in "${extractedDir}"`, { cause: err });
  }

  const optionsObj = metadata.options ?? {};
  const optionsHash = sha256Short(canonicalizeJson(optionsObj));

  const pwdPosix = fileUriToPosixPath(metadata.pwd);
  const filenamePosix = fileUriToPosixPath(metadata.filename);
  const wrapperFilename = opts.wrapperFilename;

  // Map from normalized content key -> file bytes (deduplicates hardlinks/entries naturally)
  const contentEntries = new Map<string, Buffer>();

  const dataPath = path.join(extractedDir, 'data');
  let dataInoKey: string | null = null;
  let dataIsWrapper = false;

  if (existsSync(dataPath)) {
    const dataStat = await fs.stat(dataPath);
    dataInoKey = `${dataStat.dev}:${dataStat.ino}`;

    if (wrapperFilename && filenamePosix && path.posix.basename(filenamePosix) === wrapperFilename) {
      dataIsWrapper = true;
    }

    if (!dataIsWrapper) {
      let dataKey = 'data';
      if (filenamePosix) {
        dataKey = pwdPosix
          ? `file:${path.posix.relative(pwdPosix, filenamePosix)}`
          : `file:${filenamePosix.replace(/^\/+/, '')}`;
      }
      const dataBuf = await fs.readFile(dataPath);
      contentEntries.set(dataKey, dataBuf);
    }
  }

  for (const topDir of ARCHIVE_CONTENT_DIRS) {
    const fullTopDir = path.join(extractedDir, topDir);
    if (!existsSync(fullTopDir)) {
      continue;
    }
    const files = await collectFilesRecursively(fullTopDir);
    for (const filePath of files) {
      const relFromExtract = path.relative(extractedDir, filePath).split(path.sep).join('/');
      const stat = await fs.stat(filePath);
      const inoKey = `${stat.dev}:${stat.ino}`;

      if (wrapperFilename && path.basename(filePath) === wrapperFilename) {
        continue;
      }

      // Skip redundant hardlinks to `data` (already recorded or excluded as wrapper)
      if (dataInoKey && inoKey === dataInoKey) {
        continue;
      }

      let normalizedKey: string;
      if (topDir === 'file') {
        const relFromFileDir = path.relative(fullTopDir, filePath);
        normalizedKey = normalizeFileEntryKey(relFromFileDir, pwdPosix);
      } else {
        normalizedKey = relFromExtract;
      }

      if (!contentEntries.has(normalizedKey)) {
        const buf = await fs.readFile(filePath);
        contentEntries.set(normalizedKey, buf);
      }
    }
  }

  const hash = crypto.createHash('sha256');
  const sortedKeys = Array.from(contentEntries.keys()).sort();
  for (const key of sortedKeys) {
    const buf = contentEntries.get(key)!;
    hash.update(key, 'utf8');
    hash.update('\0');
    hash.update(String(buf.length), 'utf8');
    hash.update('\0');
    hash.update(buf);
    hash.update('\0');
  }

  return {
    codeHash: hash.digest('hex').slice(0, HASH_HEX_LENGTH),
    optionsHash,
  };
}

/**
 * Strips comments and string/template literal interiors to avoid false positives in static checks.
 */
function stripCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }

    // String or template literal
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += quote;
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          out += quote;
          i++;
          break;
        }
        if (source[i] === '\n') {
          out += '\n';
        }
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

export async function detectScriptSourceSignals(scriptPath: string): Promise<ScriptSourceSignals> {
  if (!existsSync(scriptPath)) {
    throw new ScriptError(`Script file not found: "${scriptPath}"`);
  }

  const source = await fs.readFile(scriptPath, 'utf8');
  return analyzeScriptSource(source);
}

export function analyzeScriptSource(source: string): ScriptSourceSignals {
  const clean = stripCommentsAndStrings(source);
  const exported = new Set<string>();
  let hasDefaultExport = /\bexport\s+default\b/.test(clean);

  // export [async] function name(...)
  const fnDeclRegex = /\bexport\s+(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = fnDeclRegex.exec(clean)) !== null) {
    exported.add(match[1]);
  }

  // export const|let|var name = [async] (...) => | function
  const varFnRegex =
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/g;
  while ((match = varFnRegex.exec(clean)) !== null) {
    exported.add(match[1]);
  }

  // export { a, b as c, d as default }
  const namedExportRegex = /\bexport\s*\{([^}]+)\}/g;
  while ((match = namedExportRegex.exec(clean)) !== null) {
    const body = match[1];
    for (const part of body.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const asMatch = /^[A-Za-z_$][A-Za-z0-9_$]*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
      const exportName = asMatch ? asMatch[1] : trimmed;
      if (exportName === 'default') {
        hasDefaultExport = true;
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportName) && exportName !== 'options') {
        exported.add(exportName);
      }
    }
  }

  // Also detect `export const setup = ...` even when assigned a reference (e.g. `export const setup = initSetup;`)
  for (const lifecycle of ['setup', 'teardown', 'handleSummary'] as const) {
    const varRefRegex = new RegExp(`\\bexport\\s+(?:const|let|var)\\s+${lifecycle}\\b`);
    if (varRefRegex.test(clean)) {
      exported.add(lifecycle);
    }
  }

  // Detect standalone open(...) calls (not property access like `obj.open(`) without SharedArray
  const hasOpenCall = /(?:^|[^.\w$])open\s*\(/.test(clean);
  const hasSharedArray = /\bSharedArray\b/.test(clean);

  const exportedFunctions = Array.from(exported).sort();

  return {
    hasDefaultExport,
    exportedFunctions,
    hasSetup: exported.has('setup'),
    hasTeardown: exported.has('teardown'),
    hasHandleSummary: exported.has('handleSummary'),
    usesOpenWithoutSharedArray: hasOpenCall && !hasSharedArray,
  };
}
