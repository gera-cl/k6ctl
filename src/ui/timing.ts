import { getLoggerConfig, logger } from './logger';

export interface TimingEntry {
  label: string;
  durationMs: number;
}

/**
 * Formats a duration in milliseconds into a compact human-readable string.
 */
export function formatTimingMs(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (safe < 9.95) {
    return `${safe.toFixed(1)}ms`;
  }
  if (safe < 999.5) {
    return `${Math.round(safe)}ms`;
  }
  return `${(safe / 1000).toFixed(2)}s`;
}

function isDebugEnabled(): boolean {
  return getLoggerConfig().level === 'debug';
}

/**
 * Tracks elapsed durations for named phases and logs them in debug (-v) mode.
 */
export class PhaseTimer {
  private readonly startedAtNs: bigint;
  private readonly entries: TimingEntry[] = [];

  constructor() {
    this.startedAtNs = process.hrtime.bigint();
  }

  async measure<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
    const startNs = process.hrtime.bigint();
    try {
      return await fn();
    } finally {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      this.record(label, durationMs);
    }
  }

  record(label: string, durationMs: number): void {
    const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.entries.push({ label, durationMs: safeMs });
    if (isDebugEnabled()) {
      logger.debug(`timing: ${label} (${formatTimingMs(safeMs)})`);
    }
  }

  getEntries(): ReadonlyArray<TimingEntry> {
    return this.entries.slice();
  }

  totalMs(): number {
    return Number(process.hrtime.bigint() - this.startedAtNs) / 1e6;
  }

  logSummary(title: string): void {
    if (!isDebugEnabled()) {
      return;
    }
    const total = formatTimingMs(this.totalMs());
    if (this.entries.length === 0) {
      logger.debug(`timing summary (${title}): total=${total}`);
      return;
    }
    const breakdown = this.entries
      .map((entry) => `${entry.label}=${formatTimingMs(entry.durationMs)}`)
      .join(', ');
    logger.debug(`timing summary (${title}): total=${total} | ${breakdown}`);
  }
}
