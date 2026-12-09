import yaml from 'js-yaml';

export type OutputFormat = 'table' | 'json' | 'yaml';

export function isStructuredOutput(format: OutputFormat): format is 'json' | 'yaml' {
  return format === 'json' || format === 'yaml';
}

export function formatStructured(data: unknown, format: 'json' | 'yaml'): string {
  if (format === 'json') {
    return JSON.stringify(data, null, 2);
  }
  return yaml.dump(data, { noRefs: true, lineWidth: -1, sortKeys: false }).trimEnd();
}

export function printStructured(
  data: unknown,
  format: 'json' | 'yaml',
  stream: NodeJS.WritableStream = process.stdout,
): void {
  stream.write(`${formatStructured(data, format)}\n`);
}
