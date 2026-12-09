import fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from '../errors';
import { isSensitiveKey } from '../../ui/logger';
import type { EnvConfigValue } from './schema';

export const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LEGACY_SECRET_SYNTAX_REGEX = /^\{\{SECRETS\.([^.\s{}]+)\.([^\s{}]+)\}\}$/;
const LEGACY_SECRET_PREFIX_REGEX = /^\{\{SECRETS\./;

export interface LoadedEnvFile {
  entries: Record<string, EnvConfigValue>;
  warnings: string[];
}

export interface LoadEnvFileOptions {
  required?: boolean;
}

export interface ResolvedEnvEntry {
  key: string;
  source: 'config' | 'env-file' | 'cli';
  kind: 'literal' | 'secretRef' | 'configMapRef';
  value?: string;
  secretRef?: { name: string; key: string };
  configMapRef?: { name: string; key: string };
  sensitive: boolean;
}

export interface ResolvedEnv {
  entries: Record<string, ResolvedEnvEntry>;
  literals: Record<string, string>;
  secretRefs: Record<string, { name: string; key: string }>;
  configMapRefs: Record<string, { name: string; key: string }>;
  warnings: string[];
  sensitiveKeys: string[];
}

function validateEnvKey(key: string, context: string): void {
  if (!ENV_KEY_REGEX.test(key)) {
    throw new ConfigError(
      `Invalid environment variable name "${key}" in ${context}.`,
      {
        hint: 'Variable names must start with a letter or underscore and contain only letters, digits, and underscores.',
        details: { key, context },
      },
    );
  }
}

function convertLegacySecretIfNeeded(
  key: string,
  rawValue: string,
  warnings: string[],
  context: string,
): EnvConfigValue {
  const trimmed = rawValue.trim();
  const match = LEGACY_SECRET_SYNTAX_REGEX.exec(trimmed);
  if (match) {
    const [, name, secretKey] = match;
    warnings.push(
      `Environment variable "${key}" uses deprecated syntax "{{SECRETS.${name}.${secretKey}}}" (${context}). Use "env.${key}: { secretRef: { name: ${name}, key: ${secretKey} } }" in k6ctl.yaml instead.`,
    );
    return { secretRef: { name, key: secretKey } };
  }

  if (LEGACY_SECRET_PREFIX_REGEX.test(trimmed)) {
    throw new ConfigError(
      `Malformed legacy secret reference for "${key}" in ${context}: "${trimmed}".`,
      {
        hint: 'Expected "{{SECRETS.<secretName>.<secretKey>}}" or configure secretRef in k6ctl.yaml.',
      },
    );
  }

  return rawValue;
}

function parseQuotedValue(
  lines: string[],
  startLineIdx: number,
  rawAfterEq: string,
  quote: '"' | "'",
  filePath: string,
): { value: string; nextLineIdx: number } {
  let content = rawAfterEq.slice(1);
  let lineIdx = startLineIdx;
  let result = '';

  while (true) {
    let i = 0;
    while (i < content.length) {
      const ch = content[i];
      if (quote === '"' && ch === '\\') {
        if (i + 1 < content.length) {
          const next = content[i + 1];
          if (next === 'n') result += '\n';
          else if (next === 'r') result += '\r';
          else if (next === 't') result += '\t';
          else if (next === '"') result += '"';
          else if (next === '\\') result += '\\';
          else result += `\\${next}`;
          i += 2;
          continue;
        }
      }

      if (ch === quote) {
        const trailing = content.slice(i + 1).trim();
        if (trailing.length > 0 && !trailing.startsWith('#')) {
          throw new ConfigError(
            `Syntax error in env file "${filePath}" at line ${lineIdx + 1}: unexpected characters after closing quote.`,
          );
        }
        return { value: result, nextLineIdx: lineIdx };
      }

      result += ch;
      i++;
    }

    lineIdx++;
    if (lineIdx >= lines.length) {
      throw new ConfigError(
        `Syntax error in env file "${filePath}" at line ${startLineIdx + 1}: unterminated ${quote === '"' ? 'double' : 'single'} quote.`,
      );
    }
    result += '\n';
    content = lines[lineIdx];
  }
}

function parseUnquotedValue(raw: string): string {
  // Strip inline comment only when preceded by whitespace
  let inSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '#' && inSpace) {
      return raw.slice(0, i).trim();
    }
    inSpace = ch === ' ' || ch === '\t';
  }
  return raw.trim();
}

/**
 * Parses and strictly validates a .env file (UTF-8, empty values allowed, invalid syntax is fatal — fix B2).
 * Supports legacy {{SECRETS.name.key}} with deprecation warnings.
 */
export function loadEnvFile(
  filePath: string,
  opts: LoadEnvFileOptions = {},
): LoadedEnvFile {
  const required = opts.required ?? false;
  const resolvedPath = path.resolve(filePath);

  if (!fs.existsSync(resolvedPath)) {
    if (required) {
      throw new ConfigError(`Environment file not found: "${filePath}".`, {
        details: { path: resolvedPath },
      });
    }
    return { entries: {}, warnings: [] };
  }

  let rawContent: string;
  try {
    rawContent = fs.readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Failed to read environment file "${filePath}".`, {
      cause: err,
    });
  }

  // Strip UTF-8 BOM if present
  if (rawContent.charCodeAt(0) === 0xfeff) {
    rawContent = rawContent.slice(1);
  }

  const lines = rawContent.split(/\r?\n/);
  const entries: Record<string, EnvConfigValue> = {};
  const warnings: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const lineWithoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trimStart()
      : trimmed;

    const eqIdx = lineWithoutExport.indexOf('=');
    if (eqIdx === -1) {
      throw new ConfigError(
        `Syntax error in env file "${filePath}" at line ${lineNum}: expected KEY=VALUE.`,
      );
    }

    const key = lineWithoutExport.slice(0, eqIdx).trim();
    if (key.length === 0) {
      throw new ConfigError(
        `Syntax error in env file "${filePath}" at line ${lineNum}: missing variable name before "=".`,
      );
    }

    validateEnvKey(key, `env file "${filePath}" line ${lineNum}`);

    const rawValuePart = lineWithoutExport.slice(eqIdx + 1);
    const trimmedStart = rawValuePart.trimStart();

    let parsedValue: string;
    if (trimmedStart.startsWith('"') || trimmedStart.startsWith("'")) {
      const quote = trimmedStart[0] as '"' | "'";
      const quoted = parseQuotedValue(lines, i, trimmedStart, quote, filePath);
      parsedValue = quoted.value;
      i = quoted.nextLineIdx;
    } else {
      parsedValue = parseUnquotedValue(rawValuePart);
    }

    entries[key] = convertLegacySecretIfNeeded(
      key,
      parsedValue,
      warnings,
      `${filePath}:${lineNum}`,
    );
  }

  return { entries, warnings };
}

/**
 * Parses repeatable `-e KEY=VAL` CLI flags. Supports `=` inside values and empty values.
 */
export function parseEnvFlags(flags: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};

  for (const raw of flags) {
    const eqIdx = raw.indexOf('=');
    if (eqIdx <= 0) {
      throw new ConfigError(
        `Invalid -e/--env flag "${raw}": expected KEY=VALUE format.`,
        { hint: 'Example: -e BASE_URL=https://example.com or -e EMPTY_VAR=' },
      );
    }

    const key = raw.slice(0, eqIdx);
    const value = raw.slice(eqIdx + 1);
    validateEnvKey(key, 'CLI -e/--env flag');
    result[key] = value;
  }

  return result;
}

function isLoadedEnvFile(
  input: LoadedEnvFile | Record<string, EnvConfigValue> | undefined,
): input is LoadedEnvFile {
  if (!input || typeof input !== 'object') return false;
  return (
    'entries' in input &&
    'warnings' in input &&
    typeof input.entries === 'object' &&
    Array.isArray(input.warnings)
  );
}

function isSecretRef(val: EnvConfigValue): val is { secretRef: { name: string; key: string } } {
  return typeof val === 'object' && val !== null && 'secretRef' in val;
}

function isConfigMapRef(
  val: EnvConfigValue,
): val is { configMapRef: { name: string; key: string } } {
  return typeof val === 'object' && val !== null && 'configMapRef' in val;
}

/**
 * Resolves environment variables with precedence: CLI (-e) > --env-file > config.env (§10).
 */
export function resolveEnvVars(
  configEnv: Record<string, EnvConfigValue> = {},
  envFileInput: LoadedEnvFile | Record<string, EnvConfigValue> = {},
  cliEntries: Record<string, EnvConfigValue> = {},
): ResolvedEnv {
  const warnings: string[] = [];
  const envFileEntries = isLoadedEnvFile(envFileInput) ? envFileInput.entries : envFileInput;

  if (isLoadedEnvFile(envFileInput)) {
    warnings.push(...envFileInput.warnings);
  }

  const layers: Array<{
    source: 'config' | 'env-file' | 'cli';
    map: Record<string, EnvConfigValue>;
  }> = [
    { source: 'config', map: configEnv },
    { source: 'env-file', map: envFileEntries },
    { source: 'cli', map: cliEntries },
  ];

  const entries: Record<string, ResolvedEnvEntry> = {};

  for (const layer of layers) {
    for (const [key, rawVal] of Object.entries(layer.map)) {
      validateEnvKey(key, layer.source);

      const normalizedVal =
        typeof rawVal === 'string'
          ? convertLegacySecretIfNeeded(key, rawVal, warnings, layer.source)
          : rawVal;

      if (isSecretRef(normalizedVal)) {
        entries[key] = {
          key,
          source: layer.source,
          kind: 'secretRef',
          secretRef: { ...normalizedVal.secretRef },
          sensitive: true,
        };
      } else if (isConfigMapRef(normalizedVal)) {
        entries[key] = {
          key,
          source: layer.source,
          kind: 'configMapRef',
          configMapRef: { ...normalizedVal.configMapRef },
          sensitive: isSensitiveKey(key),
        };
      } else {
        entries[key] = {
          key,
          source: layer.source,
          kind: 'literal',
          value: normalizedVal,
          sensitive: isSensitiveKey(key),
        };
      }
    }
  }

  const literals: Record<string, string> = {};
  const secretRefs: Record<string, { name: string; key: string }> = {};
  const configMapRefs: Record<string, { name: string; key: string }> = {};
  const sensitiveKeys: string[] = [];

  for (const entry of Object.values(entries)) {
    if (entry.kind === 'literal' && entry.value !== undefined) {
      literals[entry.key] = entry.value;
    } else if (entry.kind === 'secretRef' && entry.secretRef) {
      secretRefs[entry.key] = entry.secretRef;
    } else if (entry.kind === 'configMapRef' && entry.configMapRef) {
      configMapRefs[entry.key] = entry.configMapRef;
    }

    if (entry.sensitive) {
      sensitiveKeys.push(entry.key);
    }
  }

  sensitiveKeys.sort();

  return {
    entries,
    literals,
    secretRefs,
    configMapRefs,
    warnings,
    sensitiveKeys,
  };
}
