import { createHash, randomBytes } from 'node:crypto';
import { getStore, type HarnessStore } from '../db';
import { PENDING_OAUTH_TTL_MS } from '../db/repositories/oauth-flows';
import { requireProviderPreset } from './registry';
import { ProviderError, type OAuthCredential, type ProviderPreset } from './types';

function b64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function isOAuthConfigured(preset: ProviderPreset): boolean {
  if (!preset.oauth) return false;
  return !!process.env[preset.oauth.clientIdEnv];
}

export function oauthClientSecret(preset: ProviderPreset): string | undefined {
  if (!preset.oauth?.clientSecretEnv) return undefined;
  return process.env[preset.oauth.clientSecretEnv] || undefined;
}

export interface AuthorizeStart {
  authorizeUrl: string;
  state: string;
}

export function createAuthorizeStart(
  providerId: string,
  origin: string,
  store: HarnessStore = getStore(),
): AuthorizeStart {
  const preset = requireProviderPreset(providerId);
  if (!preset.oauth || !isOAuthConfigured(preset)) {
    throw new ProviderError(
      'OAuth is not configured for this provider. Set the client id environment variable first.',
      providerId,
      'OAUTH_NOT_CONFIGURED',
    );
  }
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(32));
  const redirectUri = `${origin}/api/providers/${providerId}/oauth/callback`;
  const url = new URL(preset.oauth.authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', process.env[preset.oauth.clientIdEnv]!);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', preset.oauth.scope);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  for (const [key, value] of Object.entries(preset.oauth.extraAuthorizeParams ?? {})) {
    url.searchParams.set(key, value);
  }
  store.setPendingOAuthFlow({
    providerId,
    state,
    codeVerifier: verifier,
    redirectUri,
    createdAt: Date.now(),
  });
  store.prunePendingOAuthFlows(PENDING_OAUTH_TTL_MS);
  return { authorizeUrl: url.toString(), state };
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function requestToken(
  providerId: string,
  body: Record<string, string>,
): Promise<TokenResponse> {
  const preset = requireProviderPreset(providerId);
  const oauth = preset.oauth;
  if (!oauth) {
    throw new ProviderError('Provider has no OAuth flow.', providerId, 'OAUTH_NOT_CONFIGURED');
  }
  // client_id and client_secret belong here so every grant type carries them
  // and providers without OAuth metadata fail with a clean ProviderError
  // instead of a TypeError on the missing configuration.
  body.client_id = process.env[oauth.clientIdEnv]!;
  const secret = oauthClientSecret(preset);
  if (secret) body.client_secret = secret;
  const response = await fetch(oauth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'forge-harness' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || data.error || !data.access_token) {
    const message =
      data.error_description ?? data.error ?? `Token endpoint returned ${response.status}`;
    throw new ProviderError(
      `OAuth token exchange failed: ${message}`,
      providerId,
      'OAUTH_EXCHANGE_FAILED',
    );
  }
  return data;
}

export async function exchangeOAuthCode(
  providerId: string,
  input: { code: string; state: string },
  store: HarnessStore = getStore(),
): Promise<OAuthCredential> {
  const flow = store.getPendingOAuthFlow(input.state);
  if (!flow || flow.providerId !== providerId) {
    throw new ProviderError('Unknown or expired OAuth state.', providerId, 'OAUTH_STATE_INVALID');
  }
  store.deletePendingOAuthFlow(input.state);
  store.prunePendingOAuthFlows(PENDING_OAUTH_TTL_MS);
  const data = await requestToken(providerId, {
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: flow.codeVerifier,
    redirect_uri: flow.redirectUri,
  });
  return {
    kind: 'oauth',
    accessToken: data.access_token!,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    accountLabel: 'OAuth account',
  };
}

export async function refreshOAuthToken(
  providerId: string,
  refreshToken: string,
): Promise<OAuthCredential> {
  const data = await requestToken(providerId, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  return {
    kind: 'oauth',
    accessToken: data.access_token!,
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    accountLabel: 'OAuth account',
  };
}

export function clearPendingFlows(store: HarnessStore = getStore()): void {
  store.clearPendingOAuthFlows();
}
