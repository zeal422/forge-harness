import type { HarnessStore } from '../db';
import { requireProviderPreset } from './registry';
import { randomState, resolveOAuthClientId } from './oauth-token';
import { ProviderError, type OAuthCredential, type ProviderPreset } from './types';

// Internal Copilot token endpoint. Unofficial and undocumented; GitHub may
// change or block it without notice, which the preset notes already state.
export const COPILOT_TOKEN_EXCHANGE_URL = 'https://api.github.com/copilot_internal/v2/token';

export interface CopilotDeviceStart {
  kind: 'device';
  state: string;
  userCode: string;
  verificationUri: string;
  intervalMs: number;
  expiresInMs: number;
}

export type CopilotPollResult =
  | { status: 'pending'; intervalMs: number }
  | { status: 'slow_down'; intervalMs: number }
  | { status: 'connected' };

const pollInFlight = new Map<string, Promise<CopilotPollResult>>();

// Current device attempt per provider+origin, retained across network
// calls so a superseded poll (a newer start replaced it) can be told
// apart from the live attempt at every step. Keyed by store so test
// stores stay isolated; markers are never cleared on failure or connect,
// only overwritten by the next start.
const currentAttemptByStore = new WeakMap<object, Map<string, string>>();

function attemptKey(providerId: string, appOrigin: string | null): string {
  return `${providerId}\0${appOrigin ?? ''}`;
}

function markCurrentAttempt(
  store: HarnessStore,
  providerId: string,
  appOrigin: string | null,
  state: string,
): void {
  let perStore = currentAttemptByStore.get(store);
  if (!perStore) {
    perStore = new Map();
    currentAttemptByStore.set(store, perStore);
  }
  perStore.set(attemptKey(providerId, appOrigin), state);
}

function adoptAttempt(
  store: HarnessStore,
  providerId: string,
  appOrigin: string | null,
  state: string,
): boolean {
  const current = currentAttemptByStore.get(store)?.get(attemptKey(providerId, appOrigin));
  if (current === undefined) {
    // Seeded rows and post-restart polls have no marker yet: adopt them.
    markCurrentAttempt(store, providerId, appOrigin, state);
    return true;
  }
  return current === state;
}

function isCurrentAttempt(
  store: HarnessStore,
  providerId: string,
  appOrigin: string | null,
  state: string,
): boolean {
  return currentAttemptByStore.get(store)?.get(attemptKey(providerId, appOrigin)) === state;
}

function staleAttemptError(providerId: string): ProviderError {
  return new ProviderError('Unknown or expired OAuth flow.', providerId, 'OAUTH_STATE_INVALID');
}

function deviceSessionExpiredMs(expiresInSeconds: number): number {
  return expiresInSeconds * 1000;
}

export async function startCopilotDeviceFlow(
  providerId: string,
  origin: string,
  store: HarnessStore,
): Promise<CopilotDeviceStart> {
  const preset = requireProviderPreset(providerId);
  const oauth = preset.oauth!;
  const clientId = resolveOAuthClientId(preset)!;
  const response = await fetch(oauth.deviceCodeUrl!, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'forge-harness',
    },
    body: JSON.stringify({ client_id: clientId, scope: oauth.scope! }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };
  if (
    !response.ok ||
    !data.device_code ||
    !data.user_code ||
    !data.verification_uri ||
    !data.expires_in
  ) {
    throw new ProviderError(
      `Device code request failed: ${data.error_description ?? data.error ?? `HTTP ${response.status}`}`,
      providerId,
      'OAUTH_EXCHANGE_FAILED',
    );
  }
  const intervalMs = (data.interval ?? 5) * 1000;
  const expiresInMs = deviceSessionExpiredMs(data.expires_in);
  const state = randomState();
  const createdAt = Date.now();
  store.deletePendingOAuthFlowsForProviderOrigin(providerId, origin);
  store.setPendingOAuthFlow({
    state,
    providerId,
    codeVerifier: null,
    redirectUri: null,
    createdAt,
    flowKind: 'device',
    appOrigin: origin,
    deviceCode: data.device_code,
    intervalMs,
    expiresAt: createdAt + expiresInMs,
  });
  markCurrentAttempt(store, providerId, origin, state);
  return {
    kind: 'device',
    state,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    intervalMs,
    expiresInMs,
  };
}

async function exchangeCopilotToken(
  preset: ProviderPreset,
  providerId: string,
  githubToken: string,
): Promise<OAuthCredential> {
  const headers: Record<string, string> = {
    Authorization: `token ${githubToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  // The internal endpoint expects the editor headers the preset declares
  // for model requests; OAuth endpoints never receive Authorization from
  // the preset (the validator rejects it), so composing is safe here.
  for (const [name, value] of Object.entries(preset.headers as Record<string, string>)) {
    headers[name] = value;
  }
  const response = await fetch(COPILOT_TOKEN_EXCHANGE_URL, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json().catch(() => ({}))) as {
    token?: string;
    expires_at?: number;
  };
  if (!response.ok || !data.token) {
    throw new ProviderError(
      `Copilot token exchange failed: HTTP ${response.status}`,
      providerId,
      'OAUTH_EXCHANGE_FAILED',
    );
  }
  return {
    kind: 'oauth',
    accessToken: data.token,
    refreshToken: githubToken,
    expiresAt: typeof data.expires_at === 'number' ? data.expires_at * 1000 : undefined,
    accountLabel: 'GitHub Copilot',
  };
}

async function pollCopilotDeviceFlowOnce(
  providerId: string,
  state: string,
  store: HarnessStore,
): Promise<CopilotPollResult> {
  const preset = requireProviderPreset(providerId);
  const flow = store.getPendingOAuthFlow(state);
  if (!flow || flow.providerId !== providerId || flow.flowKind !== 'device' || !flow.deviceCode) {
    throw new ProviderError('Unknown or expired OAuth flow.', providerId, 'OAUTH_STATE_INVALID');
  }
  if (!adoptAttempt(store, providerId, flow.appOrigin, state)) {
    throw staleAttemptError(providerId);
  }
  const response = await fetch(preset.oauth!.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'forge-harness',
    },
    body: JSON.stringify({
      client_id: resolveOAuthClientId(preset)!,
      device_code: flow.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!isCurrentAttempt(store, providerId, flow.appOrigin, state)) {
    throw staleAttemptError(providerId);
  }
  if (data.access_token) {
    // Consume before the Copilot exchange so a failed exchange cannot
    // replay the GitHub token through a second poll, and a concurrent
    // redemption of the same state loses instead of double-exchanging.
    const consumed = store.consumePendingOAuthFlow(flow.state);
    if (!consumed) {
      throw staleAttemptError(providerId);
    }
    const credential = await exchangeCopilotToken(preset, providerId, data.access_token);
    if (!isCurrentAttempt(store, providerId, flow.appOrigin, state)) {
      throw staleAttemptError(providerId);
    }
    store.setProviderCredential(providerId, credential);
    return { status: 'connected' };
  }
  if (data.error === 'authorization_pending') {
    return { status: 'pending', intervalMs: flow.intervalMs ?? 5000 };
  }
  if (data.error === 'slow_down') {
    const intervalMs = (flow.intervalMs ?? 5000) + 5000;
    store.updatePendingOAuthFlowInterval(flow.state, intervalMs);
    return { status: 'slow_down', intervalMs };
  }
  if (data.error === 'access_denied' || data.error === 'expired_token') {
    store.deletePendingOAuthFlow(flow.state);
    throw new ProviderError(
      `GitHub device login ${data.error === 'access_denied' ? 'was denied' : 'expired'}. Start the Copilot login again.`,
      providerId,
      'OAUTH_DEVICE_DENIED',
    );
  }
  throw new ProviderError(
    `OAuth token exchange failed: ${data.error_description ?? data.error ?? `HTTP ${response.status}`}`,
    providerId,
    'OAUTH_EXCHANGE_FAILED',
  );
}

/**
 * One in-flight poll per state: overlapping UI polls share the same
 * GitHub call instead of racing the device code.
 */
export function pollCopilotDeviceFlow(
  providerId: string,
  state: string,
  store: HarnessStore,
): Promise<CopilotPollResult> {
  const existing = pollInFlight.get(state);
  if (existing) return existing;
  const promise = pollCopilotDeviceFlowOnce(providerId, state, store).finally(() => {
    pollInFlight.delete(state);
  });
  pollInFlight.set(state, promise);
  return promise;
}

export async function refreshCopilotToken(
  providerId: string,
  stored: OAuthCredential,
): Promise<OAuthCredential> {
  // The core refresh entry guarantees a stored refresh token exists.
  return exchangeCopilotToken(requireProviderPreset(providerId), providerId, stored.refreshToken!);
}
