import { bold } from './colors';

const ANSI_ESCAPE_REGEX = /\x1b\[[0-9;]*[a-zA-Z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_REGEX, '');
}

export function truncateMiddle(text: string, maxLen: number, ellipsis = '…'): string {
  if (maxLen <= 0) {
    return '';
  }
  const plain = stripAnsi(text);
  if (plain.length <= maxLen) {
    return text;
  }
  if (maxLen <= ellipsis.length) {
    return ellipsis.slice(0, maxLen);
  }
  const available = maxLen - ellipsis.length;
  const headLen = Math.ceil(available / 2);
  const tailLen = Math.floor(available / 2);
  return `${plain.slice(0, headLen)}${ellipsis}${tailLen > 0 ? plain.slice(-tailLen) : ''}`;
}

export interface TableOptions {
  indent?: number;
  columnGap?: number;
  align?: Array<'left' | 'right'>;
  maxColWidths?: Array<number | undefined>;
  showHeader?: boolean;
  boldHeader?: boolean;
  emptyMessage?: string;
}

function padVisible(cell: string, targetWidth: number, align: 'left' | 'right'): string {
  const visibleLen = stripAnsi(cell).length;
  const padding = Math.max(0, targetWidth - visibleLen);
  if (padding === 0) {
    return cell;
  }
  const spaces = ' '.repeat(padding);
  return align === 'right' ? `${spaces}${cell}` : `${cell}${spaces}`;
}

export function renderTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  opts: TableOptions = {},
): string {
  const indent = ' '.repeat(opts.indent ?? 0);
  const gap = ' '.repeat(opts.columnGap ?? 2);
  const showHeader = opts.showHeader ?? true;
  const boldHeader = opts.boldHeader ?? true;
  const align = opts.align ?? [];
  const maxColWidths = opts.maxColWidths ?? [];

  if (rows.length === 0 && opts.emptyMessage) {
    return `${indent}${opts.emptyMessage}`;
  }

  const colCount = Math.max(
    headers.length,
    ...rows.map((r) => r.length),
  );

  const normalizedHeaders = Array.from({ length: colCount }, (_, i) => {
    const raw = headers[i] ?? '';
    const maxW = maxColWidths[i];
    return maxW !== undefined ? truncateMiddle(raw, maxW) : raw;
  });

  const normalizedRows = rows.map((row) =>
    Array.from({ length: colCount }, (_, i) => {
      const raw = row[i] ?? '';
      const maxW = maxColWidths[i];
      return maxW !== undefined ? truncateMiddle(raw, maxW) : raw;
    }),
  );

  const widths = new Array<number>(colCount).fill(0);
  if (showHeader) {
    for (let c = 0; c < colCount; c++) {
      widths[c] = Math.max(widths[c], stripAnsi(normalizedHeaders[c]).length);
    }
  }
  for (const row of normalizedRows) {
    for (let c = 0; c < colCount; c++) {
      widths[c] = Math.max(widths[c], stripAnsi(row[c]).length);
    }
  }

  const lines: string[] = [];

  if (showHeader && headers.length > 0) {
    const headerLine = normalizedHeaders
      .map((cell, c) => {
        const styled = boldHeader ? bold(cell) : cell;
        return padVisible(styled, widths[c], align[c] ?? 'left');
      })
      .join(gap)
      .trimEnd();
    lines.push(`${indent}${headerLine}`);
  }

  for (const row of normalizedRows) {
    const rowLine = row
      .map((cell, c) => padVisible(cell, widths[c], align[c] ?? 'left'))
      .join(gap)
      .trimEnd();
    lines.push(`${indent}${rowLine}`);
  }

  return lines.join('\n');
}
