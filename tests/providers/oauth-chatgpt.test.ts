import { createServer as createNetServer } from 'node:net';
import { get as httpGet } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessStore } from '@/lib/db';
import {
  refreshOAuthToken,
  startOAuthFlow,
  stopChatGPTLoopbackListener,
} from '@/lib/providers/oauth';

const ORIGIN = 'http://localhost:3000';
let store: HarnessStore;

beforeEach(() => {
  store = new HarnessStore(':memory:');
});

afterEach(() => {
  stopChatGPTLoopbackListener();
  store.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fakeJwt(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
  })}.sig`;
}

function httpGetText(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    httpGet(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    }).on('error', reject);
  });
}

async function eventuallyRefused(url: string): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await httpGetText(url);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

describe('ChatGPT loopback flow', () => {
  function stubChatGptToken(accessToken: string): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          access_token: accessToken,
          refresh_token: 'chatgpt-refresh-123',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('starts with a fixed loopback authorize URL and stores the pending row', async () => {
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    expect(start.kind).toBe('loopback');
    if (start.kind !== 'loopback') throw new Error('expected loopback');
    expect(start.callbackOrigin).toBe('http://localhost:1455');
    const url = new URL(start.authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('app_EMoamEEZ73f0CkXaXp7hrann');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(url.searchParams.get('scope')).toBe('openid profile email offline_access');
    expect(url.searchParams.get('id_token_add_organizations')).toBe('true');
    expect(url.searchParams.get('codex_cli_simplified_flow')).toBe('true');
    expect(url.searchParams.get('originator')).toBe('codex_cli_rs');
    const row = store.getPendingOAuthFlow(start.state)!;
    expect(row).toMatchObject({
      providerId: 'chatgpt',
      redirectUri: 'http://localhost:1455/auth/callback',
      appOrigin: ORIGIN,
    });
    expect(row.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  });

  it('settles only on a valid state and stores the account id', async () => {
    const fetchMock = stubChatGptToken(fakeJwt('acct-123'));
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (start.kind !== 'loopback') throw new Error('expected loopback');
    const base = 'http://127.0.0.1:1455';

    const wrongPath = await httpGetText(`${base}/nope?code=x&state=${start.state}`);
    expect(wrongPath.status).toBe(404);
    const badState = await httpGetText(`${base}/auth/callback?code=abc&state=${start.state}x`);
    expect(badState.status).toBe(400);
    expect(badState.body).toContain('Invalid or expired OAuth state');
    expect(fetchMock).not.toHaveBeenCalled();

    const ok = await httpGetText(`${base}/auth/callback?code=abc&state=${start.state}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('Connected.');
    expect(ok.body).toContain(JSON.stringify(ORIGIN));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1]!;
    const headers = new Headers(init.headers);
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(String(init.body));
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('client_id')).toBe('app_EMoamEEZ73f0CkXaXp7hrann');
    expect(form.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(form.get('scope')).toBe('openid profile email offline_access');
    expect(form.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,}$/);

    const stored = store.getProviderCredential('chatgpt');
    expect(stored).toMatchObject({
      kind: 'oauth',
      refreshToken: 'chatgpt-refresh-123',
      accountId: 'acct-123',
    });
    // Listener closes after settling.
    expect(await eventuallyRefused(`${base}/auth/callback?code=x&state=y`)).toBe(true);
  });

  it('fails clearly and deletes prior rows when the loopback port is busy', async () => {
    const first = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (first.kind !== 'loopback') throw new Error('expected loopback');
    stopChatGPTLoopbackListener();
    const blocker = createNetServer();
    await new Promise<void>((resolve) => blocker.listen(1455, '127.0.0.1', resolve));
    try {
      await expect(startOAuthFlow('chatgpt', ORIGIN, store)).rejects.toThrow(/Could not bind/);
      expect(store.getPendingOAuthFlow(first.state)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('preserves the account id when a refresh token omits the claim', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: 'opaque-new-access-123' }), {
            status: 200,
          }),
      ),
    );
    const credential = await refreshOAuthToken('chatgpt', {
      kind: 'oauth',
      accessToken: 'old-access',
      refreshToken: 'chatgpt-refresh-123',
      accountId: 'acct-123',
      accountLabel: 'ChatGPT subscription',
    });
    expect(credential.accountId).toBe('acct-123');
    expect(credential.refreshToken).toBe('chatgpt-refresh-123');
  });
});

describe('ChatGPT loopback failure branches', () => {
  function httpRequest(method: string, path: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpGet({ host: '127.0.0.1', port: 1455, path, method }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      });
      req.on('error', reject);
    });
  }

  it('returns an error page and closes when the token exchange fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (start.kind !== 'loopback') throw new Error('expected loopback');
    const res = await httpGetText(
      `http://127.0.0.1:1455/auth/callback?code=bad&state=${start.state}`,
    );
    expect(res.status).toBe(400);
    expect(res.body).toContain('invalid_grant');
    expect(store.getProviderCredential('chatgpt')).toBeNull();
    expect(await eventuallyRefused('http://127.0.0.1:1455/auth/callback')).toBe(true);
  });

  it('rejects non-GET callbacks and missing codes without settling', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('must not exchange');
      }),
    );
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (start.kind !== 'loopback') throw new Error('expected loopback');
    const posted = await httpRequest('POST', `/auth/callback?code=abc&state=${start.state}`);
    expect(posted.status).toBe(404);
    const noCode = await httpGetText(`http://127.0.0.1:1455/auth/callback?state=${start.state}`);
    expect(noCode.status).toBe(400);
    const noState = await httpGetText('http://127.0.0.1:1455/auth/callback?code=abc');
    expect(noState.status).toBe(400);
    expect(store.getPendingOAuthFlow(start.state)).not.toBeNull();
  });

  it('stores no expiry when the exchange omits expires_in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: fakeJwt('acct-noexp') }), { status: 200 }),
      ),
    );
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (start.kind !== 'loopback') throw new Error('expected loopback');
    const res = await httpGetText(
      `http://127.0.0.1:1455/auth/callback?code=abc&state=${start.state}`,
    );
    expect(res.status).toBe(200);
    const stored = store.getProviderCredential('chatgpt');
    expect(stored).toMatchObject({ kind: 'oauth', accountId: 'acct-noexp' });
    if (stored?.kind === 'oauth') expect(stored.expiresAt).toBeUndefined();
  });

  it('replaces the refresh token and falls back on malformed JWTs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: 'aaa.notjsonpayload.bbb',
              refresh_token: 'new-refresh-999',
              expires_in: 3600,
            }),
            { status: 200 },
          ),
      ),
    );
    const credential = await refreshOAuthToken('chatgpt', {
      kind: 'oauth',
      accessToken: 'old-access',
      refreshToken: 'old-refresh-123',
      accountId: 'acct-keep',
    });
    expect(credential.refreshToken).toBe('new-refresh-999');
    expect(credential.accountId).toBe('acct-keep');
    expect(credential.expiresAt).toBeGreaterThan(Date.now());
  });
});

describe('ChatGPT listener restart', () => {
  it('rebinds cleanly on a second start while the first listener was active', async () => {
    const first = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (first.kind !== 'loopback') throw new Error('expected loopback');
    const second = await startOAuthFlow('chatgpt', ORIGIN, store);
    expect(second.kind).toBe('loopback');
    expect(store.getPendingOAuthFlow(first.state)).toBeNull();
  });
});

describe('ChatGPT listener lifecycle hardening', () => {
  it('closes the bound server when pending-flow storage fails after bind', async () => {
    const spy = vi.spyOn(store, 'setPendingOAuthFlow').mockImplementation(() => {
      throw new Error('db write failed');
    });
    await expect(startOAuthFlow('chatgpt', ORIGIN, store)).rejects.toThrow(/db write failed/);
    spy.mockRestore();
    // Port was released: a fresh start binds and succeeds.
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    expect(start.kind).toBe('loopback');
  });

  it('answers malformed request targets with 400 instead of hanging', async () => {
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (start.kind !== 'loopback') throw new Error('expected loopback');
    const malformed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpGet({ host: '127.0.0.1', port: 1455, path: '//' }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      });
      req.on('error', reject);
    });
    expect(malformed.status).toBe(400);
    const alive = await httpGetText('http://127.0.0.1:1455/nope');
    expect(alive.status).toBe(404);
  });

  it('does not delete pending rows again when binding fails', async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolve) => blocker.listen(1455, '127.0.0.1', resolve));
    const spy = vi.spyOn(store, 'deletePendingOAuthFlowsForProvider');
    try {
      await expect(startOAuthFlow('chatgpt', ORIGIN, store)).rejects.toThrow(/Could not bind/);
      // Only the pre-bind clear at attempt start ran; the failure path
      // must not wipe rows another concurrent start may have inserted.
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('a late-settling callback closes only its own listener, not the replacement', async () => {
    let exchangeStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (exchangeStarted = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        exchangeStarted();
        await new Promise((resolve) => setTimeout(resolve, 150));
        return new Response(
          JSON.stringify({ access_token: fakeJwt('acct-overlap'), expires_in: 3600 }),
          { status: 200 },
        );
      }),
    );
    const first = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (first.kind !== 'loopback') throw new Error('expected loopback');
    const callbackPromise = httpGetText(
      `http://127.0.0.1:1455/auth/callback?code=abc&state=${first.state}`,
    );
    await started;
    const second = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (second.kind !== 'loopback') throw new Error('expected loopback');
    const settled = await callbackPromise;
    // B's start awaited A's listener close (the in-flight callback), so
    // A legitimately completes first and B becomes current afterwards.
    expect(settled.status).toBe(200);
    // Replacement listener B is still serving after A settled.
    const probe = await httpGetText('http://127.0.0.1:1455/nope');
    expect(probe.status).toBe(404);
    expect(store.getPendingOAuthFlow(second.state)).not.toBeNull();
  });
});

it('surfaces the generic message when settling throws a non-Error', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw 'token endpoint exploded';
    }),
  );
  const start = await startOAuthFlow('chatgpt', ORIGIN, store);
  if (start.kind !== 'loopback') throw new Error('expected loopback');
  const res = await httpGetText(
    `http://127.0.0.1:1455/auth/callback?code=abc&state=${start.state}`,
  );
  expect(res.status).toBe(400);
  expect(res.body).toContain('OAuth callback failed.');
});

describe('ChatGPT attempt ownership', () => {
  it('adopts a seeded pending row with no current-attempt marker', async () => {
    store.setPendingOAuthFlow({
      state: 'seeded-chatgpt-state',
      providerId: 'chatgpt',
      codeVerifier: 'seeded-verifier',
      redirectUri: 'http://localhost:1455/auth/callback',
      createdAt: Date.now(),
      flowKind: 'redirect',
      appOrigin: ORIGIN,
      deviceCode: null,
      intervalMs: null,
      expiresAt: Date.now() + 600_000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: fakeJwt('acct-seeded') }), {
            status: 200,
          }),
      ),
    );
    const { exchangeOAuthCode } = await import('@/lib/providers/oauth');
    const credential = await exchangeOAuthCode(
      'chatgpt',
      { code: 'seeded-code', state: 'seeded-chatgpt-state' },
      store,
    );
    expect(credential).toMatchObject({ kind: 'oauth', accountId: 'acct-seeded' });
  });

  it('rejects an exchange whose state is not the current attempt', async () => {
    const start = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (start.kind !== 'loopback') throw new Error('expected loopback');
    store.setPendingOAuthFlow({
      state: 'other-chatgpt-state',
      providerId: 'chatgpt',
      codeVerifier: 'other-verifier',
      redirectUri: 'http://localhost:1455/auth/callback',
      createdAt: Date.now(),
      flowKind: 'redirect',
      appOrigin: ORIGIN,
      deviceCode: null,
      intervalMs: null,
      expiresAt: Date.now() + 600_000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('must not reach token endpoint');
      }),
    );
    const { exchangeOAuthCode } = await import('@/lib/providers/oauth');
    await expect(
      exchangeOAuthCode('chatgpt', { code: 'x', state: 'other-chatgpt-state' }, store),
    ).rejects.toThrow(/Unknown or expired OAuth state/);
    expect(store.getPendingOAuthFlow('other-chatgpt-state')).toBeNull();
  });

  it('a delayed app-route exchange superseded by B cannot overwrite B credential', async () => {
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((resolve) => (releaseA = resolve));
    let markStarted: () => void = () => undefined;
    const startedA = new Promise<void>((resolve) => (markStarted = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const form = new URLSearchParams(String(init?.body));
        if (form.get('code') === 'a-code') {
          markStarted();
          await gateA;
          return new Response(JSON.stringify({ access_token: fakeJwt('acct-a') }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ access_token: fakeJwt('acct-b'), expires_in: 3600 }), {
          status: 200,
        });
      }),
    );
    const { exchangeOAuthCode } = await import('@/lib/providers/oauth');
    const first = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (first.kind !== 'loopback') throw new Error('expected loopback');
    const exchangeA = exchangeOAuthCode('chatgpt', { code: 'a-code', state: first.state }, store);
    await startedA;
    const second = await startOAuthFlow('chatgpt', ORIGIN, store);
    if (second.kind !== 'loopback') throw new Error('expected loopback');
    const settledB = await httpGetText(
      `http://127.0.0.1:1455/auth/callback?code=b-code&state=${second.state}`,
    );
    expect(settledB.status).toBe(200);
    expect(store.getProviderCredential('chatgpt')).toMatchObject({
      kind: 'oauth',
      accountId: 'acct-b',
    });
    releaseA();
    await expect(exchangeA).rejects.toThrow(/Unknown or expired OAuth state/);
    expect(store.getProviderCredential('chatgpt')).toMatchObject({
      kind: 'oauth',
      accountId: 'acct-b',
    });
  });
});
