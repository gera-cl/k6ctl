import { ConfigError } from '../errors';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      copy[k] = deepClone(v);
    }
    return copy as T;
  }
  return value;
}

/**
 * Merges two config objects according to §6.4 rules:
 * - Plain objects: deep merge by key
 * - Arrays: full replacement (no concatenation)
 * - null: deletes the inherited key
 * - undefined: ignored
 */
export function deepMergeConfig(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result = deepClone(base);

  for (const [key, overrideVal] of Object.entries(override)) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }

    if (overrideVal === undefined) {
      continue;
    }

    if (overrideVal === null) {
      delete result[key];
      continue;
    }

    const baseVal = result[key];
    if (isPlainObject(baseVal) && isPlainObject(overrideVal)) {
      result[key] = deepMergeConfig(baseVal, overrideVal);
    } else if (isPlainObject(overrideVal)) {
      // Strip nested null tombstones even when no base object existed
      result[key] = deepMergeConfig({}, overrideVal);
    } else {
      result[key] = deepClone(overrideVal);
    }
  }

  return result;
}

const INTERPOLATION_REGEX = /(\\)?\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;

function interpolateString(
  input: string,
  env: NodeJS.ProcessEnv,
  fieldPath: string,
): string {
  return input.replace(
    INTERPOLATION_REGEX,
    (match, escaped: string | undefined, varName: string, defaultVal: string | undefined) => {
      if (escaped) {
        return match.slice(1);
      }

      const raw = env[varName];
      if (defaultVal !== undefined) {
        return raw !== undefined && raw !== '' ? raw : defaultVal;
      }

      if (raw === undefined) {
        const location = fieldPath ? ` (at "${fieldPath}")` : '';
        throw new ConfigError(
          `Missing required environment variable "${varName}" referenced in configuration${location}.`,
          {
            hint: `Export ${varName} in your environment or provide a fallback with \${${varName}:-default}.`,
            details: { variable: varName, path: fieldPath || undefined },
          },
        );
      }

      return raw;
    },
  );
}

export function interpolateEnvVars<T>(obj: T, env: NodeJS.ProcessEnv = process.env): T {
  function walk(value: unknown, currentPath: string): unknown {
    if (typeof value === 'string') {
      return interpolateString(value, env, currentPath);
    }
    if (Array.isArray(value)) {
      return value.map((item, idx) => walk(item, `${currentPath}[${idx}]`));
    }
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        const nextPath = currentPath ? `${currentPath}.${k}` : k;
        out[k] = walk(v, nextPath);
      }
      return out;
    }
    return value;
  }

  return walk(obj, '') as T;
}
