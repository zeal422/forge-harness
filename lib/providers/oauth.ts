import { getStore, type HarnessStore } from '../db';
import { PENDING_OAUTH_TTL_MS } from '../db/repositories/oauth-flows';
import { isVercelDeployment } from '../deploy-target';
import { exchangeChatGPTCode, refreshChatGPTToken, startChatGPTFlow } from './oauth-chatgpt';
import {
  refreshCopilotToken,
  startCopilotDeviceFlow,
  pollCopilotDeviceFlow,
  type CopilotPollResult,
} from './oauth-copilot';
import { exchangeOpenRouterCode, startOpenRouterFlow } from './oauth-openrouter';
import { pkcePair, randomState, requestToken, resolveOAuthClientId } from './oauth-token';
import { requireProviderPreset } from './registry';
import {
  ProviderError,
  type OAuthCredential,
  type ProviderCredential,
  type ProviderPreset,
} from './types';

export { pollCopilotDeviceFlow, type CopilotPollResult };
export { stopChatGPTLoopbackListener } from './oauth-chatgpt';
export { oauthClientSecret } from './oauth-token';

/**
 * Whether the flow's client configuration resolves right now: built-in
 * public client ids always resolve, env-configured ids need the variable,
 * and client-less flows (OpenRouter) always resolve.
 */
export function isOAuthConfigured(preset: ProviderPreset): boolean {
  if (!preset.oauth) return false;
  return resolveOAuthClientId(preset) !== undefined || isClientlessFlow(preset);
}

function isClientlessFlow(preset: ProviderPreset): boolean {
  const oauth = preset.oauth;
  return Boolean(oauth) && !oauth?.clientId && !oauth?.clientIdEnv;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * Whether the UI may offer login for this preset on this deployment.
 * ChatGPT needs a loopback listener on the browser's machine, so it is
 * offered only from loopback app origins (same machine, or localhost
 * port forwarding) and never on hosted deployments. When the origin is
 * unknown the loopback check is skipped.
 */
export function isOAuthAvailable(preset: ProviderPreset, origin?: string): boolean {
  if (!isOAuthConfigured(preset)) return false;
  if (preset.id === 'chatgpt') {
    if (isVercelDeployment()) return false;
    if (origin !== undefined && !isLoopbackOrigin(origin)) return false;
  }
  return true;
}

export interface AuthorizeStart {
  authorizeUrl: string;
  state: string;
}

export type OAuthStart =
  | { kind: 'redirect'; authorizeUrl: string; state: string }
  | { kind: 'loopback'; authorizeUrl: string; state: string; callbackOrigin: string }
  | {
      kind: 'device';
      state: string;
      userCode: string;
      verificationUri: string;
      intervalMs: number;
      expiresInMs: number;
    };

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
  // Standard redirect starts assume the full authorize shape; provider
  // strategies with other shapes dispatch elsewhere in startOAuthFlow.
  if (!preset.oauth.authorizeUrl || !preset.oauth.scope || !preset.oauth.extraAuthorizeParams) {
    throw new ProviderError(
      'OAuth is not configured for this provider. Set the client id environment variable first.',
      providerId,
      'OAUTH_NOT_CONFIGURED',
    );
  }
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const redirectUri =
    preset.oauth.redirectUri ?? `${origin}/api/providers/${providerId}/oauth/callback`;
  const url = new URL(preset.oauth.authorizeUrl!);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', resolveOAuthClientId(preset)!);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', preset.oauth.scope!);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  for (const [key, value] of Object.entries(preset.oauth.extraAuthorizeParams!)) {
    url.searchParams.set(key, value);
  }
  const createdAt = Date.now();
  store.setPendingOAuthFlow({
    providerId,
    state,
    codeVerifier: verifier,
    redirectUri,
    createdAt,
    flowKind: 'redirect',
    appOrigin: origin,
    deviceCode: null,
    intervalMs: null,
    expiresAt: createdAt + PENDING_OAUTH_TTL_MS,
  });
  store.prunePendingOAuthFlows(PENDING_OAUTH_TTL_MS);
  return { authorizeUrl: url.toString(), state };
}

export async function startOAuthFlow(
  providerId: string,
  origin: string,
  store: HarnessStore = getStore(),
): Promise<OAuthStart> {
  const preset = requireProviderPreset(providerId);
  if (!preset.oauth || !isOAuthAvailable(preset, origin)) {
    throw new ProviderError(
      'OAuth is not configured for this provider. Set the client id environment variable first.',
      providerId,
      'OAUTH_NOT_CONFIGURED',
    );
  }
  if (preset.id === 'chatgpt') return startChatGPTFlow(providerId, origin, store);
  if (preset.oauth.flow === 'device') return startCopilotDeviceFlow(providerId, origin, store);
  if (preset.id === 'openrouter') return startOpenRouterFlow(providerId, origin, store);
  const standard = createAuthorizeStart(providerId, origin, store);
  return { kind: 'redirect', authorizeUrl: standard.authorizeUrl, state: standard.state };
}

export async function exchangeOAuthCode(
  providerId: string,
  input: { code: string; state?: string },
  store: HarnessStore = getStore(),
  origin?: string,
): Promise<ProviderCredential> {
  const preset = requireProviderPreset(providerId);
  if (preset.id === 'chatgpt') {
    return exchangeChatGPTCode(providerId, { code: input.code, state: input.state ?? '' }, store);
  }
  if (preset.id === 'openrouter') {
    return exchangeOpenRouterCode(providerId, input.code, input.state ?? '', origin ?? '', store);
  }
  const flow = store.consumePendingOAuthFlow(input.state ?? '');
  if (!flow || flow.providerId !== providerId || !flow.codeVerifier || !flow.redirectUri) {
    throw new ProviderError('Unknown or expired OAuth state.', providerId, 'OAUTH_STATE_INVALID');
  }
  store.prunePendingOAuthFlows(PENDING_OAUTH_TTL_MS);
  const data = await requestToken(providerId, {
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: flow.codeVerifier,
    redirect_uri: flow.redirectUri,
  });
  const credential: OAuthCredential = {
    kind: 'oauth',
    accessToken: data.access_token!,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    accountLabel: 'OAuth account',
  };
  return credential;
}

export async function refreshOAuthToken(
  providerId: string,
  stored: OAuthCredential,
): Promise<OAuthCredential> {
  const preset = requireProviderPreset(providerId);
  if (!stored.refreshToken) {
    throw new ProviderError(
      'OAuth refresh needs the stored refresh token.',
      providerId,
      'OAUTH_EXCHANGE_FAILED',
    );
  }
  const refreshed =
    preset.oauth?.flow === 'device'
      ? await refreshCopilotToken(providerId, stored)
      : preset.id === 'chatgpt'
        ? await refreshChatGPTToken(providerId, stored)
        : await requestToken(providerId, {
            grant_type: 'refresh_token',
            refresh_token: stored.refreshToken,
          }).then((data): OAuthCredential => ({
            kind: 'oauth',
            accessToken: data.access_token!,
            refreshToken: data.refresh_token ?? stored.refreshToken,
            expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
            accountLabel: stored.accountLabel ?? 'OAuth account',
          }));
  // Provider refreshes that omit account metadata (Copilot re-exchange)
  // must not drop a previously resolved account id; a returned provider
  // account id (ChatGPT JWT claim) wins when present.
  return refreshed.accountId ? refreshed : { ...refreshed, accountId: stored.accountId };
}

export function clearPendingFlows(store: HarnessStore = getStore()): void {
  store.clearPendingOAuthFlows();
}
