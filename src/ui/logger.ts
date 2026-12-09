import { cyan, gray, green, red, setColorEnabled, yellow } from './colors';
import type { OutputFormat } from './output';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
};

export const REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_KEY_PATTERN =
  /(?:token|secret|password|passwd|pwd|api[_-]?key|auth|credential|private[_-]?key|bearer|cookie|session|access[_-]?key|client[_-]?secret)/i;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function redactSensitive(text: string, secretValues: readonly string[] = []): string {
  if (!text || secretValues.length === 0) {
    return text;
  }

  // Sort longest first to prevent partial replacements
  const uniqueSecrets = Array.from(new Set(secretValues.filter((v) => v.length > 0))).sort(
    (a, b) => b.length - a.length,
  );

  let result = text;
  for (const secret of uniqueSecrets) {
    result = result.split(secret).join(REDACTED_VALUE);
  }
  return result;
}

export function redactObject<T>(obj: T, secretValues: readonly string[] = []): T {
  const seen = new WeakMap<object, unknown>();

  function walk(value: unknown, parentKey?: string): unknown {
    if (typeof value === 'string') {
      if (parentKey && isSensitiveKey(parentKey) && value.length > 0) {
        return REDACTED_VALUE;
      }
      return redactSensitive(value, secretValues);
    }

    if (value === null || typeof value !== 'object') {
      return value;
    }

    if (seen.has(value)) {
      return seen.get(value);
    }

    if (Array.isArray(value)) {
      const arr: unknown[] = [];
      seen.set(value, arr);
      for (const item of value) {
        arr.push(walk(item));
      }
      return arr;
    }

    const record = value as Record<string, unknown>;
    const clone: Record<string, unknown> = {};
    seen.set(value, clone);

    // Handle Kubernetes env entries: { name: "API_TOKEN", value: "..." }
    const isK8sEnvItem =
      typeof record.name === 'string' &&
      typeof record.value === 'string' &&
      isSensitiveKey(record.name);

    for (const [k, v] of Object.entries(record)) {
      if (isK8sEnvItem && k === 'value' && typeof v === 'string' && v.length > 0) {
        clone[k] = REDACTED_VALUE;
      } else {
        clone[k] = walk(v, k);
      }
    }

    return clone;
  }

  return walk(obj) as T;
}

export interface LoggerConfig {
  level: LogLevel;
  outputFormat: OutputFormat;
  noColor: boolean;
  stream: NodeJS.WritableStream;
}

export interface ConfigureLoggerOptions {
  level?: LogLevel;
  outputFormat?: OutputFormat;
  noColor?: boolean;
  quiet?: boolean;
  verbose?: boolean;
  stream?: NodeJS.WritableStream;
}

const state: LoggerConfig = {
  level: 'info',
  outputFormat: 'table',
  noColor: false,
  stream: process.stderr,
};

const registeredSecrets = new Set<string>();

export function configureLogger(opts: ConfigureLoggerOptions): void {
  if (opts.outputFormat !== undefined) {
    state.outputFormat = opts.outputFormat;
  }
  if (opts.noColor !== undefined) {
    state.noColor = opts.noColor;
    setColorEnabled(!opts.noColor);
  }
  if (opts.stream !== undefined) {
    state.stream = opts.stream;
  }
  if (opts.level !== undefined) {
    state.level = opts.level;
  } else if (opts.verbose) {
    state.level = 'debug';
  } else if (opts.quiet) {
    state.level = 'error';
  }
}

export function getLoggerConfig(): Readonly<LoggerConfig> {
  return { ...state };
}

export function registerSecrets(values: Iterable<string>): void {
  for (const val of values) {
    if (val) {
      registeredSecrets.add(val);
    }
  }
}

export function clearSecrets(): void {
  registeredSecrets.clear();
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[state.level];
}

function formatArgs(message: string, args: unknown[]): string {
  const parts = [message];
  for (const arg of args) {
    if (typeof arg === 'string') {
      parts.push(arg);
    } else {
      try {
        parts.push(JSON.stringify(arg));
      } catch {
        parts.push(String(arg));
      }
    }
  }
  const combined = parts.join(' ');
  return registeredSecrets.size > 0
    ? redactSensitive(combined, Array.from(registeredSecrets))
    : combined;
}

function writeLine(prefix: string, message: string, args: unknown[]): void {
  const text = formatArgs(message, args);
  // All logger output goes to stderr (guarantees stdout stays clean for tables/json/yaml pipes)
  state.stream.write(`${prefix} ${text}\n`);
}

export const logger = {
  debug(message: string, ...args: unknown[]): void {
    if (!shouldLog('debug')) return;
    writeLine(gray('[debug]'), message, args);
  },

  info(message: string, ...args: unknown[]): void {
    if (!shouldLog('info')) return;
    writeLine(cyan('ℹ'), message, args);
  },

  success(message: string, ...args: unknown[]): void {
    if (!shouldLog('info')) return;
    writeLine(green('✔'), message, args);
  },

  warn(message: string, ...args: unknown[]): void {
    if (!shouldLog('warn')) return;
    writeLine(yellow('⚠'), message, args);
  },

  error(message: string, ...args: unknown[]): void {
    if (!shouldLog('error')) return;
    writeLine(red('✖'), message, args);
  },
};
