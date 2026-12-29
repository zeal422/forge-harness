import { createHash, randomBytes } from 'node:crypto';
import { requireProviderPreset } from './registry';
import { ProviderError, type ProviderPreset } from './types';

export function b64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function randomState(): string {
  return b64url(randomBytes(32));
}

/** Built-in public client id wins; otherwise the configured env value. */
export function resolveOAuthClientId(preset: ProviderPreset): string | undefined {
  const oauth = preset.oauth;
  if (!oauth) return undefined;
  if (oauth.clientId) return oauth.clientId;
  if (oauth.clientIdEnv) return process.env[oauth.clientIdEnv] || undefined;
  return undefined;
}

export function oauthClientSecret(preset: ProviderPreset): string | undefined {
  if (!preset.oauth?.clientSecretEnv) return undefined;
  return process.env[preset.oauth.clientSecretEnv] || undefined;
}

export interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/**
 * Shared token-endpoint call for code exchange and refresh. Never sends a
 * client_id the flow does not have (client-less exchanges omit it), and
 * honors the preset's declared body format.
 */
export async function requestToken(
  providerId: string,
  body: Record<string, string>,
): Promise<TokenResponse> {
  const preset = requireProviderPreset(providerId);
  const oauth = preset.oauth;
  if (!oauth) {
    throw new ProviderError('Provider has no OAuth flow.', providerId, 'OAUTH_NOT_CONFIGURED');
  }
  const clientId = resolveOAuthClientId(preset);
  if (clientId) body.client_id = clientId;
  const secret = oauthClientSecret(preset);
  if (secret) body.client_secret = secret;
  const form = oauth.tokenRequestFormat === 'form';
  const response = await fetch(oauth.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      'User-Agent': 'forge-harness',
      Accept: 'application/json',
    },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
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

/**
 * Reads the ChatGPT account id claim from an access token. The decode is
 * unverified on purpose: the id only routes the chatgpt-account-id header,
 * and the provider still validates the token itself on every request.
 */
export function jwtChatgptAccountId(accessToken: string): string | undefined {
  try {
    const payloadPart = accessToken.split('.')[1];
    if (!payloadPart) return undefined;
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
      'https://api.openai.com/auth'?: { chatgpt_account_id?: unknown };
    };
    const accountId = payload['https://api.openai.com/auth']?.chatgpt_account_id;
    return typeof accountId === 'string' && accountId.length > 0 ? accountId : undefined;
  } catch {
    return undefined;
  }
}
