import { createServer, type Server } from 'node:http';
import { PENDING_OAUTH_TTL_MS } from '../db/repositories/oauth-flows';
import type { HarnessStore } from '../db';
import { renderOAuthCallback } from './oauth-callback-html';
import {
  jwtChatgptAccountId,
  pkcePair,
  randomState,
  requestToken,
  resolveOAuthClientId,
} from './oauth-token';
import { requireProviderPreset } from './registry';
import { ProviderError, type OAuthCredential, type ProviderCredential } from './types';

const LOOPBACK_PORT = 1455;
const LOOPBACK_HOST = '127.0.0.1';
export const CHATGPT_CALLBACK_ORIGIN = `http://localhost:${LOOPBACK_PORT}`;
const CALLBACK_PATH = '/auth/callback';

export interface ChatGPTLoopbackStart {
  kind: 'loopback';
  authorizeUrl: string;
  state: string;
  callbackOrigin: string;
}

interface ActiveListener {
  server: Server;
  timeout: ReturnType<typeof setTimeout>;
  closed: boolean;
}

let activeListener: ActiveListener | null = null;
let closingListener: Promise<void> | null = null;

// Current login attempt per store, retained across the token exchange so
// a superseded attempt cannot overwrite a newer login's credential when
// its delayed exchange finally returns. Keyed by provider only: the
// loopback listener is a singleton per process anyway.
const currentAttemptByStore = new WeakMap<object, Map<string, string>>();

function markCurrentAttempt(store: HarnessStore, providerId: string, state: string): void {
  let perStore = currentAttemptByStore.get(store);
  if (!perStore) {
    perStore = new Map();
    currentAttemptByStore.set(store, perStore);
  }
  perStore.set(providerId, state);
}

function adoptAttempt(store: HarnessStore, providerId: string, state: string): boolean {
  const current = currentAttemptByStore.get(store)?.get(providerId);
  if (current === undefined) {
    // Seeded rows and post-restart exchanges have no marker yet: adopt.
    markCurrentAttempt(store, providerId, state);
    return true;
  }
  return current === state;
}

function isCurrentAttempt(store: HarnessStore, providerId: string, state: string): boolean {
  return currentAttemptByStore.get(store)?.get(providerId) === state;
}

// Closes exactly this attempt's listener. A callback settling late (after
// a newer start replaced the singleton) must not close its replacement.
function closeListener(listener: ActiveListener): Promise<void> {
  if (!listener.closed) {
    listener.closed = true;
    clearTimeout(listener.timeout);
    if (activeListener === listener) activeListener = null;
    closingListener = new Promise((resolve) => {
      listener.server.close(() => resolve());
    });
  }
  return closingListener!;
}

async function closeActiveListener(): Promise<void> {
  if (activeListener) {
    await closeListener(activeListener);
  } else if (closingListener) {
    await closingListener;
  }
}

/** Test/shutdown cleanup for the singleton loopback listener. */
export function stopChatGPTLoopbackListener(): void {
  if (activeListener) void closeListener(activeListener);
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(LOOPBACK_PORT, LOOPBACK_HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function settleCallback(
  providerId: string,
  code: string,
  state: string,
  appOrigin: string,
  store: HarnessStore,
): Promise<Response> {
  try {
    const credential = await exchangeChatGPTCode(providerId, { code, state }, store);
    store.setProviderCredential(providerId, credential);
    return renderOAuthCallback(providerId, true, 'Connected.', appOrigin);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'OAuth callback failed.';
    return renderOAuthCallback(providerId, false, message, appOrigin);
  }
}

export async function exchangeChatGPTCode(
  providerId: string,
  input: { code: string; state: string },
  store: HarnessStore,
): Promise<ProviderCredential> {
  const flow = store.consumePendingOAuthFlow(input.state);
  if (!flow || flow.providerId !== providerId || !flow.codeVerifier || !flow.redirectUri) {
    throw new ProviderError('Unknown or expired OAuth state.', providerId, 'OAUTH_STATE_INVALID');
  }
  if (!adoptAttempt(store, providerId, flow.state)) {
    throw new ProviderError('Unknown or expired OAuth state.', providerId, 'OAUTH_STATE_INVALID');
  }
  const data = await requestToken(providerId, {
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: flow.codeVerifier,
    redirect_uri: flow.redirectUri,
    scope: requireProviderPreset(providerId).oauth!.scope!,
  });
  if (!isCurrentAttempt(store, providerId, flow.state)) {
    throw new ProviderError('Unknown or expired OAuth state.', providerId, 'OAUTH_STATE_INVALID');
  }
  const credential: OAuthCredential = {
    kind: 'oauth',
    accessToken: data.access_token!,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    accountLabel: 'ChatGPT subscription',
    accountId: jwtChatgptAccountId(data.access_token!),
  };
  return credential;
}

export async function refreshChatGPTToken(
  providerId: string,
  stored: OAuthCredential,
): Promise<OAuthCredential> {
  // The core refresh entry guarantees a stored refresh token exists.
  const data = await requestToken(providerId, {
    grant_type: 'refresh_token',
    refresh_token: stored.refreshToken!,
    scope: requireProviderPreset(providerId).oauth!.scope!,
  });
  return {
    kind: 'oauth',
    accessToken: data.access_token!,
    refreshToken: data.refresh_token ?? stored.refreshToken,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    accountLabel: stored.accountLabel ?? 'ChatGPT subscription',
    // A refreshed token may omit the account claim; keep the prior id.
    accountId: jwtChatgptAccountId(data.access_token!) ?? stored.accountId,
  };
}

/**
 * ChatGPT login cannot use the app callback: the Codex client only accepts
 * the fixed loopback redirect, so starting a flow binds a short-lived
 * listener on this machine and the provider redirects the browser to it.
 */
export async function startChatGPTFlow(
  providerId: string,
  origin: string,
  store: HarnessStore,
): Promise<ChatGPTLoopbackStart> {
  const preset = requireProviderPreset(providerId);
  const oauth = preset.oauth!;
  const redirectUri = oauth.redirectUri!;
  await closeActiveListener();
  store.deletePendingOAuthFlowsForProvider(providerId);

  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const url = new URL(oauth.authorizeUrl!);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', resolveOAuthClientId(preset)!);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', oauth.scope!);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  for (const [key, value] of Object.entries(oauth.extraAuthorizeParams!)) {
    url.searchParams.set(key, value);
  }

  const listener: ActiveListener = {
    server: undefined as unknown as Server,
    timeout: undefined as unknown as ReturnType<typeof setTimeout>,
    closed: false,
  };
  listener.timeout = setTimeout(() => {
    closeListener(listener);
  }, PENDING_OAUTH_TTL_MS);
  listener.timeout.unref?.();

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const requestUrl = new URL(req.url!, CHATGPT_CALLBACK_ORIGIN);
        if (req.method !== 'GET' || requestUrl.pathname !== CALLBACK_PATH) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found.');
          return;
        }
        const code = requestUrl.searchParams.get('code');
        const callbackState = requestUrl.searchParams.get('state');
        const flow = callbackState ? store.getPendingOAuthFlow(callbackState) : null;
        if (!code || !callbackState || !flow || flow.providerId !== providerId) {
          const page = renderOAuthCallback(
            providerId,
            false,
            'Invalid or expired OAuth state. Return to Forge and start the login again.',
            origin,
          );
          res.writeHead(page.status, Object.fromEntries(page.headers.entries()));
          res.end(await page.text());
          return;
        }
        const page = await settleCallback(providerId, code, callbackState, origin, store);
        res.writeHead(page.status, Object.fromEntries(page.headers.entries()));
        res.end(await page.text(), () => {
          closeListener(listener);
        });
      } catch {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end('Bad request.');
      }
    })();
  });
  listener.server = server;

  try {
    await listen(server);
  } catch {
    // Delete nothing here: this attempt inserted no row, and a concurrent
    // successful start's row must survive this attempt's bind failure.
    closeListener(listener);
    throw new ProviderError(
      `Could not bind the ChatGPT loopback listener on port ${LOOPBACK_PORT}. Another app may be using it; close it and try again.`,
      providerId,
      'OAUTH_LOOPBACK_BIND_FAILED',
    );
  }

  // Insert the pending row only after the listener is bound, so a bound
  // port never leaves a flow nobody can complete. If storage fails, close
  // the bound server so the port is not leaked unreachable.
  const createdAt = Date.now();
  try {
    store.setPendingOAuthFlow({
      state,
      providerId,
      codeVerifier: verifier,
      redirectUri,
      createdAt,
      flowKind: 'redirect',
      appOrigin: origin,
      deviceCode: null,
      intervalMs: null,
      expiresAt: createdAt + PENDING_OAUTH_TTL_MS,
    });
  } catch (error) {
    closeListener(listener);
    throw error;
  }
  markCurrentAttempt(store, providerId, state);
  activeListener = listener;
  return {
    kind: 'loopback',
    authorizeUrl: url.toString(),
    state,
    callbackOrigin: CHATGPT_CALLBACK_ORIGIN,
  };
}
