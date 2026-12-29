import type { HarnessStore } from '../db';
import { providerRequestHeaders } from '../agent/llm/shared';
import { getProviderPreset, listProviderPresets, requireProviderPreset } from './registry';
import { isOAuthConfigured, refreshOAuthToken } from './oauth';
import { maskSecret } from './crypto';
import {
  ProviderError,
  type OAuthCredential,
  type ProviderCredential,
  type ProviderCredentialSummary,
} from './types';

export type ResolvedAuth =
  | { kind: 'none'; reason: string }
  | { kind: 'api-key'; apiKey: string; source: 'stored' | 'environment' }
  | {
      kind: 'oauth';
      accessToken: string;
      refreshToken?: string;
      expiresAt?: number;
      accountId?: string;
    };

const EXPIRY_SLACK_MS = 60_000;

/**
 * One refresh at a time per provider: concurrent runs must share a single
 * in-flight refresh or a rotating refresh token gets consumed twice, and the
 * second caller would permanently invalidate the stored pair.
 */
const refreshInFlight = new Map<string, Promise<void>>();

function refreshOnce(
  store: HarnessStore,
  providerId: string,
  stored: OAuthCredential,
  refresh: (providerId: string, stored: OAuthCredential) => Promise<ProviderCredential>,
): Promise<void> {
  const existing = refreshInFlight.get(providerId);
  if (existing) return existing;
  const promise = refresh(providerId, stored)
    .then((refreshed) => {
      store.setProviderCredential(providerId, refreshed);
    })
    .finally(() => {
      refreshInFlight.delete(providerId);
    });
  refreshInFlight.set(providerId, promise);
  return promise;
}

export async function resolveProviderAuth(
  store: HarnessStore,
  providerId: string,
): Promise<ResolvedAuth> {
  const preset = requireProviderPreset(providerId);

  const stored = store.getProviderCredential(providerId);
  if (stored?.kind === 'oauth') {
    const expired =
      stored.expiresAt !== undefined && stored.expiresAt - Date.now() < EXPIRY_SLACK_MS;
    if (expired && stored.refreshToken && preset.oauth && isOAuthConfigured(preset)) {
      try {
        await refreshOnce(store, providerId, stored, refreshOAuthToken);
      } catch {
        // Fall through and try the existing access token; the run will fail
        // with the provider's own error if it is no longer accepted.
      }
      const refreshed = store.getProviderCredential(providerId);
      if (refreshed?.kind === 'oauth') {
        return {
          kind: 'oauth',
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresAt: refreshed.expiresAt,
          accountId: refreshed.accountId,
        };
      }
    }
    return {
      kind: 'oauth',
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken,
      expiresAt: stored.expiresAt,
      accountId: stored.accountId,
    };
  }
  if (stored?.kind === 'api-key') {
    return { kind: 'api-key', apiKey: stored.apiKey, source: 'stored' };
  }

  for (const envKey of preset.envKeys) {
    const value = process.env[envKey]?.trim();
    if (value) {
      return { kind: 'api-key', apiKey: value, source: 'environment' };
    }
  }

  if (!preset.requiresAuth) {
    return { kind: 'none', reason: `${preset.label} does not require credentials.` };
  }

  const how = preset.envKeys[0]
    ? `set ${preset.envKeys[0]} or add an API key in the Providers panel`
    : 'add a credential in the Providers panel';
  return {
    kind: 'none',
    reason: `No credentials for ${preset.label}. ${how}.`,
  };
}

/**
 * True when at least one preset has a credential right now, through the store
 * or a BYOK environment variable. Credential-free local runtimes do not count:
 * the probes using this answer whether a usable model key exists at all.
 * Backs the health and config endpoints.
 */
export function isAnyProviderConfigured(store: HarnessStore): boolean {
  return listConfiguredProviderIds(store).length > 0;
}

/**
 * Preset ids with a credential right now, in preset order: a BYOK env var
 * set, or a stored credential row. Credential-free presets (no env keys
 * and no stored row) never appear, so local runtimes are not preferred
 * merely for needing no key. Backs the first-configured default fallback.
 */
export function listConfiguredProviderIds(store: HarnessStore): string[] {
  return listProviderPresets()
    .filter(
      (preset) =>
        preset.envKeys.some((key) => process.env[key]?.trim()) ||
        store.getProviderCredential(preset.id),
    )
    .map((preset) => preset.id);
}

export function summarizeCredentials(store: HarnessStore): ProviderCredentialSummary[] {
  const storedByProvider = new Map(
    store.listProviderCredentials().map((row) => [row.providerId, row]),
  );
  return listProviderPresets().map((preset) => {
    const stored = storedByProvider.get(preset.id);
    const credential = stored ? store.getProviderCredential(preset.id) : null;
    if (credential) {
      return {
        providerId: preset.id,
        kind: credential.kind,
        source: 'stored',
        preview:
          credential.kind === 'api-key'
            ? maskSecret(credential.apiKey)
            : maskSecret(credential.accessToken),
        label: (credential.kind === 'api-key' ? credential.label : credential.accountLabel) ?? null,
        expiresAt:
          credential.kind === 'oauth' && credential.expiresAt
            ? new Date(credential.expiresAt).toISOString()
            : null,
        updatedAt: stored!.updatedAt,
      };
    }
    const envKey = preset.envKeys.find((key) => !!process.env[key]);
    if (envKey) {
      return {
        providerId: preset.id,
        kind: 'api-key',
        source: 'environment',
        preview: maskSecret(process.env[envKey]),
        label: envKey,
        expiresAt: null,
        updatedAt: null,
      };
    }
    return {
      providerId: preset.id,
      kind: preset.authMethods.includes('oauth') ? 'oauth' : 'api-key',
      source: 'none',
      preview: null,
      label: null,
      expiresAt: null,
      updatedAt: null,
    };
  });
}

export async function testProviderConnection(
  store: HarnessStore,
  providerId: string,
): Promise<{ ok: boolean; detail: string; modelCount?: number }> {
  const preset = requireProviderPreset(providerId);
  const auth = await resolveProviderAuth(store, providerId);
  if (auth.kind === 'none') {
    if (!preset.requiresAuth) {
      return { ok: true, detail: 'No credentials required for this provider.' };
    }
    return { ok: false, detail: auth.reason };
  }

  if (preset.modelsUrl === null) {
    return {
      ok: true,
      detail: `${preset.label} credentials are present. No endpoint was probed.`,
    };
  }
  const headers = providerRequestHeaders(preset, auth);
  const url =
    preset.modelsUrl ??
    (preset.kind === 'anthropic' ? `${preset.baseUrl}/v1/models` : `${preset.baseUrl}/models`);

  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return {
        ok: false,
        detail: `${preset.label} returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`,
      };
    }
    const body = (await response.json().catch(() => null)) as {
      data?: unknown[];
      models?: unknown[];
    } | null;
    const count = body?.data?.length ?? body?.models?.length;
    return {
      ok: true,
      detail: `${preset.label} is reachable.`,
      modelCount: typeof count === 'number' ? count : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function assertCredentialShape(input: unknown): ProviderCredential {
  if (!input || typeof input !== 'object') {
    throw new ProviderError('Credential payload must be an object.', '', 'INVALID_CREDENTIAL');
  }
  const record = input as Record<string, unknown>;
  if (record.kind === 'api-key') {
    if (typeof record.apiKey !== 'string' || record.apiKey.trim().length < 8) {
      throw new ProviderError('API keys must be at least 8 characters.', '', 'INVALID_CREDENTIAL');
    }
    return {
      kind: 'api-key',
      apiKey: record.apiKey.trim(),
      label: typeof record.label === 'string' ? record.label : undefined,
    };
  }
  if (record.kind === 'oauth') {
    if (typeof record.accessToken !== 'string' || record.accessToken.length < 8) {
      throw new ProviderError(
        'OAuth tokens must include an access token.',
        '',
        'INVALID_CREDENTIAL',
      );
    }
    return {
      kind: 'oauth',
      accessToken: record.accessToken,
      refreshToken: typeof record.refreshToken === 'string' ? record.refreshToken : undefined,
      expiresAt: typeof record.expiresAt === 'number' ? record.expiresAt : undefined,
      accountLabel: typeof record.accountLabel === 'string' ? record.accountLabel : undefined,
      accountId: typeof record.accountId === 'string' ? record.accountId : undefined,
    };
  }
  throw new ProviderError('Credential kind must be api-key or oauth.', '', 'INVALID_CREDENTIAL');
}

export { getProviderPreset };
