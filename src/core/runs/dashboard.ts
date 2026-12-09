export interface DashboardUrlVars {
  name: string;
  namespace: string;
  script: string;
  startMs: number;
  endMs: number;
}

const DASHBOARD_PLACEHOLDER_REGEX = /\{\{\s*(name|namespace|script|startMs|endMs)\s*\}\}/g;

/**
 * Renders a configured dashboard URL template replacing `{{name}}`, `{{namespace}}`,
 * `{{script}}`, `{{startMs}}`, and `{{endMs}}` (§6.3, §8.3).
 */
export function renderDashboardUrl(
  template: string | undefined,
  vars: DashboardUrlVars,
): string | undefined {
  if (!template) {
    return undefined;
  }
  const trimmed = template.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const replacements: Record<keyof DashboardUrlVars, string> = {
    name: vars.name,
    namespace: vars.namespace,
    script: vars.script,
    startMs: String(Math.round(vars.startMs)),
    endMs: String(Math.round(vars.endMs)),
  };

  return trimmed.replace(
    DASHBOARD_PLACEHOLDER_REGEX,
    (_match, key: keyof DashboardUrlVars) => replacements[key],
  );
}
