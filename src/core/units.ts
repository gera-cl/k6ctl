import crypto from 'node:crypto';
import { ValidationError } from './errors';

// Empirical limit (§4 B11): k6-operator appends '-initializer' (12 chars) to job-name label (max 63 chars)
export const MAX_RUN_NAME_LENGTH = 45;

const DURATION_UNITS_SECONDS: Record<string, number> = {
  ns: 1e-9,
  us: 1e-6,
  µs: 1e-6,
  ms: 1e-3,
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

const DURATION_FULL_REGEX = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h|d))+$/;
const DURATION_PART_REGEX = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h|d)/g;
const BARE_NUMBER_REGEX = /^\d+(?:\.\d+)?$/;

export function parseDurationToSeconds(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new ValidationError(`Invalid duration: ${input}`, {
        hint: 'Duration must be a non-negative finite number or duration string like "30s", "1m30s", "500ms".',
      });
    }
    return input;
  }

  if (typeof input !== 'string') {
    throw new ValidationError(`Invalid duration type: ${typeof input}`);
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new ValidationError('Invalid duration: empty string', {
      hint: 'Expected a duration like "500ms", "30s", "1m30s", or "2h15m".',
    });
  }

  if (BARE_NUMBER_REGEX.test(trimmed)) {
    const value = Number(trimmed);
    if (!Number.isFinite(value) || value < 0) {
      throw new ValidationError(`Invalid duration: "${input}"`);
    }
    return value;
  }

  if (!DURATION_FULL_REGEX.test(trimmed)) {
    throw new ValidationError(`Invalid duration: "${input}"`, {
      hint: 'Use non-negative compound units like "500ms", "30s", "1m30s", "2h15m".',
    });
  }

  let totalSeconds = 0;
  DURATION_PART_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DURATION_PART_REGEX.exec(trimmed)) !== null) {
    const amount = Number(match[1]);
    const unit = match[2];
    const multiplier = DURATION_UNITS_SECONDS[unit];
    totalSeconds += amount * multiplier;
  }

  return Math.round(totalSeconds * 1e9) / 1e9;
}

function formatTrimmedNumber(value: number, maxDecimals = 2): string {
  return String(Number(value.toFixed(maxDecimals)));
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new ValidationError(`Invalid duration value: ${seconds}`);
  }

  if (seconds === 0) {
    return '0s';
  }

  if (seconds < 1) {
    const ms = seconds * 1000;
    return `${formatTrimmedNumber(ms, 2)}ms`;
  }

  // Round to milliseconds to prevent floating-point overflow like "59.999999s"
  const roundedSeconds = Math.round(seconds * 1000) / 1000;

  if (roundedSeconds < 60) {
    return `${formatTrimmedNumber(roundedSeconds, 2)}s`;
  }

  const totalWholeSeconds = Math.floor(roundedSeconds);
  const fractional = Math.round((roundedSeconds - totalWholeSeconds) * 1000) / 1000;

  const hours = Math.floor(totalWholeSeconds / 3600);
  const minutes = Math.floor((totalWholeSeconds % 3600) / 60);
  const secs = totalWholeSeconds % 60 + fractional;

  let out = '';
  if (hours > 0) out += `${hours}h`;
  if (minutes > 0) out += `${minutes}m`;
  if (secs > 0) out += `${formatTrimmedNumber(secs, 2)}s`;

  return out || '0s';
}

// Kubernetes CPU Quantity SI suffixes relative to 1 core (1000 millicores)
const K8S_CPU_UNIT_MILLIS: Record<string, number> = {
  '': 1000,
  n: 1e-6,
  u: 1e-3,
  m: 1,
  k: 1e6,
  M: 1e9,
  G: 1e12,
};

const K8S_CPU_REGEX = /^(\d+(?:\.\d+)?|\.\d+)(?:e([+-]?\d+))?(n|u|m|k|M|G)?$/;

export function parseK8sCpuToMillis(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new ValidationError(`Invalid Kubernetes CPU value: ${input}`);
    }
    return Math.round(input * 1000 * 1e6) / 1e6;
  }

  if (typeof input !== 'string') {
    throw new ValidationError(`Invalid Kubernetes CPU type: ${typeof input}`);
  }

  const trimmed = input.trim();
  const match = K8S_CPU_REGEX.exec(trimmed);
  if (!match) {
    throw new ValidationError(`Invalid Kubernetes CPU quantity: "${input}"`, {
      hint: 'Expected values like "500m", "1", "1.5", or "250000u".',
    });
  }

  const base = Number(match[1]);
  const exp = match[2] !== undefined ? Number(match[2]) : 0;
  const suffix = match[3] ?? '';
  const multiplier = K8S_CPU_UNIT_MILLIS[suffix];
  const millis = base * Math.pow(10, exp) * multiplier;

  if (!Number.isFinite(millis) || millis < 0) {
    throw new ValidationError(`Invalid Kubernetes CPU quantity: "${input}"`);
  }

  return Math.round(millis * 1e6) / 1e6;
}

export function formatMillisToK8sCpu(millis: number): string {
  if (!Number.isFinite(millis) || millis < 0) {
    throw new ValidationError(`Invalid CPU millis value: ${millis}`);
  }

  if (millis === 0) {
    return '0';
  }

  const rounded = Math.round(millis);
  if (rounded > 0 && rounded % 1000 === 0) {
    return String(rounded / 1000);
  }
  if (rounded === 0) {
    return `${formatTrimmedNumber(millis, 3)}m`;
  }
  return `${rounded}m`;
}

const K8S_MEMORY_UNITS: Record<string, number> = {
  '': 1,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  Ei: 1024 ** 6,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
};

const K8S_MEMORY_REGEX = /^(\d+(?:\.\d+)?|\.\d+)(?:e([+-]?\d+))?(Ki|Mi|Gi|Ti|Pi|Ei|k|K|M|G|T|P|E)?$/;

export function parseK8sMemoryToBytes(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new ValidationError(`Invalid Kubernetes memory value: ${input}`);
    }
    return Math.round(input);
  }

  if (typeof input !== 'string') {
    throw new ValidationError(`Invalid Kubernetes memory type: ${typeof input}`);
  }

  const trimmed = input.trim();
  const match = K8S_MEMORY_REGEX.exec(trimmed);
  if (!match) {
    throw new ValidationError(`Invalid Kubernetes memory quantity: "${input}"`, {
      hint: 'Expected values like "128Mi", "2Gi", "512Ki", "500M", or raw bytes.',
    });
  }

  const base = Number(match[1]);
  const exp = match[2] !== undefined ? Number(match[2]) : 0;
  const suffix = match[3] ?? '';
  const multiplier = K8S_MEMORY_UNITS[suffix];
  const bytes = base * Math.pow(10, exp) * multiplier;

  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new ValidationError(`Invalid Kubernetes memory quantity: "${input}"`);
  }

  return Math.round(bytes);
}

export function formatBytesToK8sMemory(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new ValidationError(`Invalid memory bytes value: ${bytes}`);
  }

  if (bytes === 0) {
    return '0';
  }

  const Ki = 1024;
  const Mi = 1024 ** 2;
  const Gi = 1024 ** 3;
  const Ti = 1024 ** 4;

  if (bytes >= Ti && bytes % Ti === 0) {
    return `${bytes / Ti}Ti`;
  }
  if (bytes >= Gi && bytes % Gi === 0) {
    return `${bytes / Gi}Gi`;
  }
  if (bytes >= Mi) {
    return `${Math.round(bytes / Mi)}Mi`;
  }
  if (bytes >= Ki) {
    return `${Math.round(bytes / Ki)}Ki`;
  }
  return `${Math.round(bytes)}`;
}

function stripDiacritics(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normalizes a string into a valid Kubernetes label value:
 * `[a-z0-9]([-a-z0-9_.]*[a-z0-9])?`, lowercase, max `maxLen` chars (default 63).
 */
export function sanitizeK8sLabel(value: string, maxLen = 63): string {
  if (maxLen <= 0) {
    return '';
  }

  let cleaned = stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '');

  if (cleaned.length > maxLen) {
    cleaned = cleaned.slice(0, maxLen).replace(/[^a-z0-9]+$/, '');
  }

  if (cleaned.length === 0) {
    return 'unknown'.slice(0, maxLen);
  }

  return cleaned;
}

const DNS_1123_LABEL_REGEX = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;

export function validateRunName(name: string): { valid: boolean; reason?: string } {
  if (typeof name !== 'string' || name.length === 0) {
    return { valid: false, reason: 'Run name cannot be empty.' };
  }

  if (name.length > MAX_RUN_NAME_LENGTH) {
    return {
      valid: false,
      reason: `Run name "${name}" exceeds maximum length of ${MAX_RUN_NAME_LENGTH} characters (got ${name.length}; k6-operator appends "-initializer" to Kubernetes job-name labels).`,
    };
  }

  if (!DNS_1123_LABEL_REGEX.test(name)) {
    return {
      valid: false,
      reason: `Run name "${name}" must be a valid DNS-1123 label (lowercase alphanumeric and "-", starting and ending with an alphanumeric character).`,
    };
  }

  return { valid: true };
}

function sanitizeDns1123Segment(input: string): string {
  return stripDiacritics(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

export function sanitizeRunName(scriptBaseName: string, suffix?: string): string {
  // Remove common script extensions before normalizing
  const withoutExt = scriptBaseName.replace(/\.(?:[cm]?js|[cm]?ts)$/i, '');
  let base = sanitizeDns1123Segment(withoutExt);
  if (!base) {
    base = 'k6-run';
  }

  const rawSuffix =
    suffix === undefined ? crypto.randomBytes(2).toString('hex') : suffix;
  const cleanSuffix = rawSuffix === '' ? '' : sanitizeDns1123Segment(rawSuffix);

  if (!cleanSuffix) {
    const truncated = base.slice(0, MAX_RUN_NAME_LENGTH).replace(/-+$/, '');
    return truncated || 'k6-run';
  }

  const boundedSuffix = cleanSuffix.slice(0, MAX_RUN_NAME_LENGTH).replace(/-+$/, '');
  const maxBaseLen = MAX_RUN_NAME_LENGTH - boundedSuffix.length - 1;

  if (maxBaseLen <= 0) {
    return boundedSuffix;
  }

  const truncatedBase = base.slice(0, maxBaseLen).replace(/-+$/, '');
  if (!truncatedBase) {
    return boundedSuffix;
  }

  return `${truncatedBase}-${boundedSuffix}`;
}
