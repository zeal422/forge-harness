import { listProviderPresets } from '../providers/registry';

/**
 * Server-facing redaction aggregate. Pure shape logic lives in
 * `redact-shapes.ts` (client-safe); the incomplete-tail helper lives in
 * `redact-incomplete-tail.ts`. This module re-exports both and keeps
 * configured-secret collection, which reads env/store state.
 */
export {
  REDACTED,
  REDACTION_EXEMPT_TOOLS,
  isCredentialPath,
  maskUrlPasswords,
  redactDeep,
  setOwnEntry,
  redactText,
  type RedactionOptions,
} from './redact-shapes';
export { redactIncompleteCredentialTail } from './redact-incomplete-tail';

/**
 * Configured secret values for exact-match redaction. Never throws: a
 * failing source drops only itself. Observed values are retained for the
 * process lifetime, so rotated-out credentials still mask later displays.
 */
const observedConfiguredSecrets = new Set<string>();
export function collectConfiguredSecrets(store?: {
  listProviderCredentials(): Array<{ providerId: string }>;
  getProviderCredential(providerId: string): unknown;
}): string[] {
  const secrets: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.length >= 6) secrets.push(value);
  };

  try {
    // BYOK variables come from the preset catalog (registry list, so
    // override-added OAuth client secret envs are collected too).
    for (const preset of listProviderPresets()) {
      for (const key of preset.envKeys) push(process.env[key]);
      if (preset.oauth?.clientSecretEnv) push(process.env[preset.oauth.clientSecretEnv]);
    }
  } catch {
    // Catalog failure must not lose the operator env secrets below.
  }
  push(process.env.FORGE_ACCESS_TOKEN);
  push(process.env.FORGE_SECRET_KEY);

  // Persisted provider credentials (apiKey / accessToken / refreshToken fields).
  if (store) {
    try {
      for (const summary of store.listProviderCredentials()) {
        let credential: unknown;
        try {
          credential = store.getProviderCredential(summary.providerId);
        } catch {
          continue;
        }
        if (credential && typeof credential === 'object') {
          for (const [key, value] of Object.entries(credential as Record<string, unknown>)) {
            if (/key|token|secret/i.test(key)) push(value);
          }
        }
      }
    } catch {
      // Store failure keeps the env secrets collected above.
    }
  }

  for (const secret of secrets) observedConfiguredSecrets.add(secret);
  return [...observedConfiguredSecrets];
}
