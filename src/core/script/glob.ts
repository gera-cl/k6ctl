const REGEX_META_CHARS = /[.+^$()[\]|\\{}]/;

function normalizeGlobPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

// Splits a top-level `{a,b}` group into alternatives, or returns null if invalid.
function parseBraceGroup(
  pattern: string,
  startIdx: number,
): { parts: string[]; endIdx: number } | null {
  let depth = 0;
  const parts: string[] = [];
  let partStart = startIdx + 1;

  for (let i = startIdx; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        if (parts.length === 0) {
          return null;
        }
        parts.push(pattern.slice(partStart, i));
        return { parts, endIdx: i };
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }

  return null;
}

function compileSegment(
  pattern: string,
  initialAtBoundary: boolean,
): { source: string; endsAtBoundary: boolean } {
  let out = '';
  let i = 0;
  let atBoundary = initialAtBoundary;

  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === '{') {
      const group = parseBraceGroup(pattern, i);
      if (group) {
        const compiled = group.parts.map((part) => compileSegment(part, atBoundary));
        out += `(?:${compiled.map((c) => c.source).join('|')})`;
        atBoundary = compiled.every((c) => c.endsAtBoundary);
        i = group.endIdx + 1;
        continue;
      }
    }

    if (ch === '*' && pattern[i + 1] === '*') {
      if (atBoundary && pattern[i + 2] === '/') {
        while (pattern.startsWith('**/', i)) {
          i += 3;
        }
        out += '(?:.*/)?';
        atBoundary = true;
        continue;
      }

      while (pattern[i] === '*') {
        i += 1;
      }
      out += '.*';
      atBoundary = false;
      continue;
    }

    if (ch === '*') {
      out += '[^/]*';
      atBoundary = false;
      i += 1;
      continue;
    }

    if (ch === '?') {
      out += '[^/]';
      atBoundary = false;
      i += 1;
      continue;
    }

    if (ch === '/') {
      out += '/';
      atBoundary = true;
      i += 1;
      continue;
    }

    out += REGEX_META_CHARS.test(ch) ? `\\${ch}` : ch;
    atBoundary = false;
    i += 1;
  }

  return { source: out, endsAtBoundary: atBoundary };
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeGlobPath(pattern);
  const { source } = compileSegment(normalized, true);
  return new RegExp(`^${source}$`);
}

export function matchesAnyGlob(relPath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) {
    return false;
  }
  const normalized = normalizeGlobPath(relPath);
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}
