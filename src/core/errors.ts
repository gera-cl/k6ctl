import yaml from 'js-yaml';

export const ExitCode = {
  OK: 0,
  ERROR: 1,
  TIMEOUT: 2,
  CAPACITY_EXCEEDED: 3,
  THRESHOLDS_FAILED: 99,
  STOPPED: 103,
  SCRIPT_ERROR: 107,
  ABORTED: 108,
  INTERRUPTED: 130,
  OOM_KILLED: 137,
} as const;

export type ExitCodeName = keyof typeof ExitCode;
export type ExitCodeValue = (typeof ExitCode)[ExitCodeName] | number;

export interface K6ctlErrorOptions {
  exitCode?: number;
  hint?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
  alreadyReported?: boolean;
}

export class K6ctlError extends Error {
  readonly exitCode: number;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
  readonly alreadyReported: boolean;

  constructor(message: string, opts: K6ctlErrorOptions = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = new.target.name;
    this.exitCode = opts.exitCode ?? ExitCode.ERROR;
    this.hint = opts.hint;
    this.details = opts.details;
    this.cause = opts.cause;
    this.alreadyReported = Boolean(opts.alreadyReported);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ConfigError extends K6ctlError {
  constructor(message: string, opts: Omit<K6ctlErrorOptions, 'exitCode'> = {}) {
    super(message, { ...opts, exitCode: ExitCode.ERROR });
  }
}

export class ValidationError extends K6ctlError {
  constructor(message: string, opts: Omit<K6ctlErrorOptions, 'exitCode'> = {}) {
    super(message, { ...opts, exitCode: ExitCode.ERROR });
  }
}

export class ClusterError extends K6ctlError {
  constructor(message: string, opts: Omit<K6ctlErrorOptions, 'exitCode'> = {}) {
    super(message, { ...opts, exitCode: ExitCode.ERROR });
  }
}

export class TimeoutError extends K6ctlError {
  constructor(message: string, opts: Omit<K6ctlErrorOptions, 'exitCode'> = {}) {
    super(message, { ...opts, exitCode: ExitCode.TIMEOUT });
  }
}

export class CapacityError extends K6ctlError {
  constructor(message: string, opts: Omit<K6ctlErrorOptions, 'exitCode'> = {}) {
    super(message, { ...opts, exitCode: ExitCode.CAPACITY_EXCEEDED });
  }
}

export class ScriptError extends K6ctlError {
  constructor(message: string, opts: Omit<K6ctlErrorOptions, 'exitCode'> = {}) {
    super(message, { ...opts, exitCode: ExitCode.ERROR });
  }
}

export class RunExecutionError extends K6ctlError {
  constructor(
    message: string,
    exitCodeOrOpts: number | K6ctlErrorOptions = ExitCode.ERROR,
    opts: Omit<K6ctlErrorOptions, 'exitCode'> = {},
  ) {
    if (typeof exitCodeOrOpts === 'number') {
      super(message, { ...opts, exitCode: exitCodeOrOpts });
    } else {
      super(message, { ...exitCodeOrOpts, exitCode: exitCodeOrOpts.exitCode ?? ExitCode.ERROR });
    }
  }
}

export class UserAbortError extends K6ctlError {
  constructor(
    message = 'Operation aborted by user',
    opts: Omit<K6ctlErrorOptions, 'exitCode'> = {},
  ) {
    super(message, { ...opts, exitCode: ExitCode.INTERRUPTED });
  }
}

/**
 * Returns the priority rank for exit code selection (higher = worse).
 * Hierarchy (§5.4):
 * OOM (137) > specific infra codes > generic infra (1) > script (107) > aborted (108) > stopped (103) > thresholds (99) > ok (0)
 */
function exitCodePriority(code: number): number {
  switch (code) {
    case ExitCode.OK:
      return 0;
    case ExitCode.THRESHOLDS_FAILED:
      return 10;
    case ExitCode.STOPPED:
      return 20;
    case ExitCode.ABORTED:
      return 30;
    case ExitCode.SCRIPT_ERROR:
      return 40;
    case ExitCode.ERROR:
      return 50;
    case ExitCode.OOM_KILLED:
      return 60;
    default:
      // Any other non-zero code (signal/infra/runner failure) outranks k6 domain codes and generic 1
      return 55;
  }
}

export function pickWorstExitCode(codes: readonly number[]): number {
  if (codes.length === 0) {
    return ExitCode.OK;
  }
  let worst = codes[0];
  let worstRank = exitCodePriority(worst);

  for (let i = 1; i < codes.length; i++) {
    const code = codes[i];
    const rank = exitCodePriority(code);
    if (rank > worstRank) {
      worst = code;
      worstRank = rank;
    }
  }
  return worst;
}

export interface FormatErrorOptions {
  output?: 'table' | 'json' | 'yaml';
  verbose?: boolean;
}

export interface FormattedError {
  exitCode: number;
  message: string;
  payload?: unknown;
}

export function formatError(err: unknown, opts: FormatErrorOptions = {}): FormattedError {
  const output = opts.output ?? 'table';
  const verbose = opts.verbose ?? false;
  const includeDebugDetails = verbose && !(err instanceof UserAbortError);

  let exitCode: number = ExitCode.ERROR;
  let errorType = 'Error';
  let rawMessage: string;
  let hint: string | undefined;
  let details: Record<string, unknown> | undefined;
  let cause: unknown;
  let stack: string | undefined;

  if (err instanceof K6ctlError) {
    exitCode = err.exitCode;
    errorType = err.name;
    rawMessage = err.message;
    hint = err.hint;
    details = err.details;
    cause = err.cause;
    stack = err.stack;
  } else if (err instanceof Error) {
    errorType = err.name || 'Error';
    rawMessage = err.message;
    cause = (err as Error & { cause?: unknown }).cause;
    stack = err.stack;
  } else {
    rawMessage = String(err);
  }

  const errorPayload: Record<string, unknown> = {
    type: errorType,
    message: rawMessage,
    exitCode,
  };
  if (hint) {
    errorPayload.hint = hint;
  }
  if (details && Object.keys(details).length > 0) {
    errorPayload.details = details;
  }
  if (includeDebugDetails && cause !== undefined) {
    errorPayload.cause = cause instanceof Error ? cause.message : String(cause);
  }
  if (includeDebugDetails && stack) {
    errorPayload.stack = stack;
  }

  const payload = { error: errorPayload };

  if (output === 'json') {
    return {
      exitCode,
      message: JSON.stringify(payload, null, 2),
      payload,
    };
  }

  if (output === 'yaml') {
    return {
      exitCode,
      message: yaml.dump(payload, { noRefs: true, lineWidth: -1, sortKeys: false }).trimEnd(),
      payload,
    };
  }

  const lines: string[] = [`Error: ${rawMessage}`];
  if (hint) {
    lines.push(`Hint: ${hint}`);
  }
  if (includeDebugDetails && cause !== undefined) {
    lines.push(`Cause: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (includeDebugDetails && stack) {
    lines.push(stack);
  }

  return {
    exitCode,
    message: lines.join('\n'),
    payload,
  };
}
