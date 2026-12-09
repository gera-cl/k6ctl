import { confirm, search, select } from '@inquirer/prompts';
import { UserAbortError, ValidationError } from '../core/errors';

export interface PromptChoice<T = string> {
  name: string;
  value: T;
  description?: string;
  disabled?: boolean | string;
}

export function isTTY(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'ExitPromptError' || err.name === 'AbortPromptError';
}

export async function confirmPrompt(
  message: string,
  defaultVal = false,
  yesFlag = false,
): Promise<boolean> {
  if (yesFlag) {
    return true;
  }

  if (!isTTY()) {
    throw new ValidationError('Interactive confirmation is not possible without a TTY.', {
      hint: 'Pass --yes (-y) or set K6CTL_YES=true to confirm non-interactively.',
    });
  }

  try {
    return await confirm({ message, default: defaultVal });
  } catch (err) {
    if (isAbortError(err)) {
      throw new UserAbortError('Prompt cancelled by user', { cause: err });
    }
    throw err;
  }
}

export async function searchSelectPrompt<T = string>(
  message: string,
  choices: readonly PromptChoice<T>[],
  opts: { hint?: string; pageSize?: number } = {},
): Promise<T> {
  if (choices.length === 0) {
    throw new ValidationError('No choices available for interactive selection.');
  }

  if (!isTTY()) {
    throw new ValidationError('Interactive selection is not possible without a TTY.', {
      hint: opts.hint ?? 'Provide the required value explicitly via CLI argument or flag.',
    });
  }

  try {
    return await search<T>({
      message,
      pageSize: opts.pageSize ?? 12,
      source: (term) => {
        if (!term || term.trim() === '') {
          return choices;
        }
        const needle = term.trim().toLowerCase();
        return choices.filter(
          (c) =>
            c.name.toLowerCase().includes(needle) ||
            (c.description?.toLowerCase().includes(needle) ?? false),
        );
      },
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw new UserAbortError('Prompt cancelled by user', { cause: err });
    }
    throw err;
  }
}

export async function selectPrompt<T = string>(
  message: string,
  choices: readonly PromptChoice<T>[],
  opts: { hint?: string; defaultValue?: T; pageSize?: number } = {},
): Promise<T> {
  if (choices.length === 0) {
    throw new ValidationError('No choices available for interactive selection.');
  }

  if (!isTTY()) {
    throw new ValidationError('Interactive selection is not possible without a TTY.', {
      hint: opts.hint ?? 'Provide the required value explicitly via CLI argument or flag.',
    });
  }

  try {
    return await select<T>({
      message,
      choices,
      default: opts.defaultValue,
      pageSize: opts.pageSize ?? 12,
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw new UserAbortError('Prompt cancelled by user', { cause: err });
    }
    throw err;
  }
}
