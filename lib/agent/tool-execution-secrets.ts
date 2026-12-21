import { redactToolArgs } from './run-secrets';
import { setOwnEntry } from '../security/redact';

export interface ToolCallSecretState {
  /** Redacted args copy in place: refreshSafeArgs rewrites it so pending approvals see fresh masking. */
  safeArgs: Record<string, unknown>;
  getSecrets(): ReadonlyArray<string>;
  refreshSecrets(): ReadonlyArray<string>;
  refreshSafeArgs(): Record<string, unknown>;
}

function asSecretList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

type SecretsGetter = (force?: boolean) => ReadonlyArray<string>;

function callSecretsGetter(getter: SecretsGetter, force = false): string[] {
  try {
    return asSecretList(getter(force));
  } catch {
    return [];
  }
}

/**
 * Secret resolution for one tool call. A getter resolves fresh per call so
 * mid-run credentials join the set; the initial lookup is forced because it
 * feeds outward surfaces before any wait can refresh it later.
 */
export function createToolCallSecretState(
  secretsInput: ReadonlyArray<string> | SecretsGetter | undefined,
  args: Record<string, unknown>,
): ToolCallSecretState {
  const secretsGetter = typeof secretsInput === 'function' ? (secretsInput as SecretsGetter) : null;
  let resolvedSecrets = secretsGetter
    ? callSecretsGetter(secretsGetter, true)
    : asSecretList(secretsInput ?? []);
  // Arguments cross several boundaries the result redactor never sees:
  // persisted rows, SSE events, approval payloads, hook payloads. Everything
  // outward gets the redacted copy; the tool itself runs the originals.
  const safeArgs = redactToolArgs(args, resolvedSecrets);
  const refreshSecrets = (): ReadonlyArray<string> => {
    if (secretsGetter) {
      // Forced refresh at continuation points bypasses the runner TTL cache,
      // so credentials added during a wait join before any protected surface
      // is built. Keep the union observed during this call so a credential
      // rotated away mid-call still masks call-start values.
      resolvedSecrets = [
        ...new Set([...resolvedSecrets, ...callSecretsGetter(secretsGetter, true)]),
      ];
    }
    return resolvedSecrets;
  };
  return {
    safeArgs,
    getSecrets: () => resolvedSecrets,
    refreshSecrets,
    refreshSafeArgs: () => {
      const fresh = redactToolArgs(args, resolvedSecrets);
      for (const key of Object.keys(safeArgs)) delete safeArgs[key];
      // Own-property writes only: Object.assign would hit the
      // '__proto__' setter for JSON-parsed keys and drop them.
      for (const [key, value] of Object.entries(fresh)) setOwnEntry(safeArgs, key, value);
      return safeArgs;
    },
  };
}
