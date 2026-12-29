import { PENDING_OAUTH_TTL_MS } from '../db/repositories/oauth-flows';
import type { HarnessStore } from '../db';
import { requireProviderPreset } from './registry';
import { pkcePair, randomState } from './oauth-token';
import { ProviderError, type ProviderCredential } from './types';

export interface OpenRouterStart {
  kind: 'redirect';
  authorizeUrl: string;
  state: string;
}

// Current login attempt per provider+origin, retained across the token
// exchange so a superseded attempt cannot overwrite a newer login's
// credential when its delayed fetch finally returns.
const currentAttemptByStore = new WeakMap<object, Map<string, string>>();

function attemptKey(providerId: string, appOrigin: string): string {
  return `${providerId}\0${appOrigin}`;
}

function markCurrentAttempt(
  store: HarnessStore,
  providerId: string,
  appOrigin: string,
  state: string,
): void {
  let perStore = currentAttemptByStore.get(store);
  if (!perStore) {
    perStore = new Map();
    currentAttemptByStore.set(store, perStore);
  }
  perStore.set(attemptKey(providerId, appOrigin), state);
}

function isCurrentAttempt(
  store: HarnessStore,
  providerId: string,
  appOrigin: string,
  state: string,
): boolean {
  return currentAttemptByStore.get(store)?.get(attemptKey(providerId, appOrigin)) === state;
}

function adoptAttempt(
  store: HarnessStore,
  providerId: string,
  appOrigin: string,
  state: string,
): boolean {
  const current = currentAttemptByStore.get(store)?.get(attemptKey(providerId, appOrigin));
  if (current === undefined) {
    // Seeded rows and post-restart callbacks have no marker yet: adopt.
    markCurrentAttempt(store, providerId, appOrigin, state);
    return true;
  }
  return current === state;
}

/**
 * OpenRouter login is client-less PKCE: the authorize page takes the
 * challenge, callback URL, and a state value it returns unchanged. The
 * callback is matched by that state to its pending row, and the row's
 * stored app origin must equal the server-derived callback origin.
 */
export function startOpenRouterFlow(
  providerId: string,
  origin: string,
  store: HarnessStore,
): OpenRouterStart {
  const preset = requireProviderPreset(providerId);
  const oauth = preset.oauth!;
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const callbackUrl = `${origin}/api/providers/${providerId}/oauth/callback`;
  const url = new URL(oauth.authorizeUrl!);
  url.searchParams.set('callback_url', callbackUrl);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  store.deletePendingOAuthFlowsForProviderOrigin(providerId, origin);
  const createdAt = Date.now();
  store.setPendingOAuthFlow({
    state,
    providerId,
    codeVerifier: verifier,
    redirectUri: callbackUrl,
    createdAt,
    flowKind: 'redirect',
    appOrigin: origin,
    deviceCode: null,
    intervalMs: null,
    expiresAt: createdAt + PENDING_OAUTH_TTL_MS,
  });
  markCurrentAttempt(store, providerId, origin, state);
  store.prunePendingOAuthFlows(PENDING_OAUTH_TTL_MS);
  return { kind: 'redirect', authorizeUrl: url.toString(), state };
}

export async function exchangeOpenRouterCode(
  providerId: string,
  code: string,
  state: string,
  origin: string,
  store: HarnessStore,
): Promise<ProviderCredential> {
  const preset = requireProviderPreset(providerId);
  const flow = store.getPendingOAuthFlow(state);
  if (!flow || flow.providerId !== providerId || flow.appOrigin !== origin || !flow.codeVerifier) {
    throw new ProviderError('Unknown or expired OAuth flow.', providerId, 'OAUTH_STATE_INVALID');
  }
  if (!adoptAttempt(store, providerId, origin, state)) {
    throw new ProviderError('Unknown or expired OAuth flow.', providerId, 'OAUTH_STATE_INVALID');
  }
  // Single-use: consume atomically before the network call so a failed
  // exchange cannot replay the same code and a concurrent redemption
  // loses. The peeked row was already origin-validated above, so a
  // wrong-origin callback never reaches consumption.
  const consumed = store.consumePendingOAuthFlow(flow.state);
  if (
    !consumed ||
    consumed.providerId !== providerId ||
    consumed.appOrigin !== origin ||
    !consumed.codeVerifier
  ) {
    throw new ProviderError('Unknown or expired OAuth flow.', providerId, 'OAUTH_STATE_INVALID');
  }
  const response = await fetch(preset.oauth!.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'forge-harness',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      code,
      code_verifier: consumed.codeVerifier,
      code_challenge_method: 'S256',
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json().catch(() => ({}))) as {
    key?: string;
    error?: string | { message?: string };
  };
  const key = typeof data.key === 'string' ? data.key : undefined;
  if (!response.ok || !key) {
    const detail =
      typeof data.error === 'string'
        ? data.error
        : (data.error?.message ?? `Key endpoint returned ${response.status}`);
    throw new ProviderError(
      `OAuth token exchange failed: ${detail}`,
      providerId,
      'OAUTH_EXCHANGE_FAILED',
    );
  }
  if (!isCurrentAttempt(store, providerId, origin, state)) {
    throw new ProviderError('Unknown or expired OAuth flow.', providerId, 'OAUTH_STATE_INVALID');
  }
  return { kind: 'api-key', apiKey: key, label: 'OpenRouter OAuth' };
}
