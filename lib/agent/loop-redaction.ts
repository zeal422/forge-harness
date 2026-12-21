import { redactToolArgs } from './run-secrets';
import type { RunDeps } from './run-types';

/** Redacts one provider arguments string; parsed objects get credential-aware redaction, malformed JSON is omitted. */
export function redactArgumentsString(
  argumentsJson: string,
  secrets: ReadonlyArray<string>,
): string {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? JSON.stringify(redactToolArgs(parsed as Record<string, unknown>, secrets))
      : '[redacted] malformed tool arguments omitted';
  } catch {
    return '[redacted] malformed tool arguments omitted';
  }
}

/** Guarded resolution: observed values accumulate in the caller's set, so a later throwing lookup still returns this run's union. */
export function resolveRunSecrets(deps: RunDeps, force: boolean, observed: Set<string>): string[] {
  try {
    const raw = typeof deps.secrets === 'function' ? deps.secrets(force) : deps.secrets;
    if (Array.isArray(raw)) {
      for (const value of raw) {
        if (typeof value === 'string') observed.add(value);
      }
    }
  } catch {
    // Fall through: the accumulated union below is the retained set.
  }
  return [...observed];
}
