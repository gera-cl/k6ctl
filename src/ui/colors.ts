let colorOverride: boolean | undefined;

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false' && normalized !== 'no';
}

export function setColorEnabled(enabled: boolean): void {
  colorOverride = enabled;
}

export function resetColorEnabled(): void {
  colorOverride = undefined;
}

export function isColorEnabled(): boolean {
  if (colorOverride !== undefined) {
    return colorOverride;
  }
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') {
    return false;
  }
  if (isTruthyEnv(process.env.K6CTL_NO_COLOR)) {
    return false;
  }
  return Boolean(process.stderr.isTTY);
}

function wrap(open: string, close: string): (text: string) => string {
  return (text: string): string => {
    if (!isColorEnabled() || text.length === 0) {
      return text;
    }
    return `\x1b[${open}m${text}\x1b[${close}m`;
  };
}

export const green = wrap('32', '39');
export const red = wrap('31', '39');
export const yellow = wrap('33', '39');
export const cyan = wrap('36', '39');
export const blue = wrap('34', '39');
export const gray = wrap('90', '39');
export const bold = wrap('1', '22');
export const dim = wrap('2', '22');

export const colors = {
  green,
  red,
  yellow,
  cyan,
  blue,
  gray,
  bold,
  dim,
  isColorEnabled,
  setColorEnabled,
  resetColorEnabled,
};
