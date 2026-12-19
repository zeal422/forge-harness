import { getStore, type HarnessStore } from '../db';
import {
  collectConfiguredSecrets,
  isCredentialPath,
  redactDeep,
  redactText,
  REDACTION_EXEMPT_TOOLS,
} from '../security/redact';
import type { ToolCallRecord } from '../types';

/**
 * Secret resolution for run and interactive surfaces. Retention has two
 * sources: `collectConfiguredSecrets` keeps every observed value for the
 * process lifetime, and caller-owned unions (the subagent tool across its
 * start/finish emissions, the loop and tool-execution accumulators) keep
 * values observed earlier in the run. Invoking the live getter is what
 * seeds the collector set, so production paths must resolve through it
 * before registering anything that later gets listed or emitted. No
 * module-level secret set lives here because the collector already
 * retains process-wide. Through the production tool-execution wrapper
 * (`ctx.secrets` is a live refresh getter that never throws), the
 * collector fallback in `resolveSecrets` is unreachable; it covers
 * direct consumers and injected getters instead.
 */
export function createRunSecretGetter(store: HarnessStore) {
  // Refreshed on a short TTL instead of once per run: credential decryption
  // is the expensive part, and refreshes union prior values for rotation.
  let secretsCache: { at: number; values: ReadonlyArray<string> } | null = null;
  return (force = false): ReadonlyArray<string> => {
    const now = Date.now();
    if (!secretsCache || force || now - secretsCache.at > 30_000) {
      const prior = secretsCache?.values ?? [];
      // The collector isolates per-source failures by contract; this guard
      // keeps the runner catch paths (which redact before cleanup) safe
      // even if that contract ever regresses, retaining the prior union.
      let fresh: ReadonlyArray<string> = [];
      try {
        fresh = collectConfiguredSecrets(store);
      } catch {
        fresh = [];
      }
      secretsCache = { at: now, values: [...new Set([...prior, ...fresh])] };
    }
    return secretsCache.values;
  };
}

/**
 * Stateless guarded resolution for interactive surfaces: a resolvable
 * array or getter yields its string entries of length at least 6, and any
 * failure falls back to the collector's retained set (env-only when no
 * store is reachable) instead of dropping masking entirely.
 */
export function resolveSecrets(value: unknown): string[] {
  try {
    const raw = typeof value === 'function' ? (value as () => unknown)() : value;
    if (Array.isArray(raw)) {
      return raw.filter((entry) => typeof entry === 'string' && entry.length >= 6);
    }
  } catch {
    // Fall through to the collector fallback below.
  }
  try {
    return collectConfiguredSecrets();
  } catch {
    return [];
  }
}

/**
 * The one guarded collection pattern for response-time surfaces: prefer
 * the given (or singleton) store, and fall back to env-only collection
 * when opening it fails, so a store outage never disables masking.
 */
export function collectGuardedSecrets(store?: HarnessStore): string[] {
  try {
    return collectConfiguredSecrets(store ?? getStore());
  } catch {
    try {
      return collectConfiguredSecrets();
    } catch {
      return [];
    }
  }
}

function isCredentialPathValue(value: unknown): boolean {
  return typeof value === 'string' && isCredentialPath(value);
}

/** True when either path field names a credential-shaped file. */
export function hasCredentialPathArg(args: Record<string, unknown>): boolean {
  return isCredentialPathValue(args.path) || isCredentialPathValue(args.file_path);
}

/** True when a result data object names a credential-shaped file by either path field. */
export function hasCredentialPathData(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return hasCredentialPathArg(data as Record<string, unknown>);
}

/**
 * Redacts one tool-call argument copy for outward surfaces. Credential
 * path arguments additionally mask every assignment value, mirroring the
 * credential-file result rule, because provider args may carry the
 * `file_path` alias tools normalize internally.
 */
export function redactToolArgs(
  args: Record<string, unknown>,
  secrets: ReadonlyArray<string>,
): Record<string, unknown> {
  const credential = hasCredentialPathArg(args);
  return redactDeep(args, { secrets, maskAllAssignments: credential });
}

/**
 * Redacts one stored tool-call row on a copy, mirroring the write-time
 * rules in tool-execution: arguments always mask (credential-aware from
 * the argument paths), and result/data mask unless the tool is exempt
 * and no available path field (`data.path`, `data.file_path`, `args.path`,
 * `args.file_path`) is credential-shaped. The OR across path fields matters at read time
 * because imports accept args and data independently, so a benign
 * `data.path` beside a credential `args.path` must not downgrade masking.
 */
export function redactStoredToolCall(
  call: ToolCallRecord,
  secrets: ReadonlyArray<string>,
): ToolCallRecord {
  const args = call.args ?? {};
  const argsCredential = hasCredentialPathArg(args);
  const credential = hasCredentialPathData(call.data) || argsCredential;
  const options = { secrets, maskAllAssignments: credential };
  const exempt = REDACTION_EXEMPT_TOOLS.has(call.tool) && !credential;
  return {
    ...call,
    args: redactDeep(args, { secrets, maskAllAssignments: argsCredential }),
    result:
      call.result === null || call.result === undefined || exempt
        ? call.result
        : redactText(call.result, options),
    data:
      call.data === null || call.data === undefined || exempt
        ? call.data
        : redactDeep(call.data, options),
  };
}
