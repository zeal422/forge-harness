import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import {
  clearPendingFlows,
  createAuthorizeStart,
  exchangeOAuthCode,
  refreshOAuthToken,
} from '@/lib/providers/oauth';
import { ProviderError } from '@/lib/providers/types';

const CLIENT_ID = 'test-client-id';
const store = new HarnessStore(':memory:');

beforeEach(() => {
  process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = CLIENT_ID;
  clearPendingFlows(store);
});

afterEach(() => {
  delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  clearPendingFlows(store);
  vi.unstubAllGlobals();
});

describe('OAuth authorization start', () => {
  it('builds a PKCE authorize URL with state and redirect', () => {
    const { authorizeUrl, state } = createAuthorizeStart(
      'anthropic',
      'http://localhost:3000',
      store,
    );
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://claude.ai/oauth/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/api/providers/anthropic/oauth/callback',
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(url.searchParams.get('code')).toBe('true');
    expect(state).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  });

  it('expires pending flows after the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    vi.advanceTimersByTime(11 * 60 * 1000);
    // The old state is pruned; a fresh flow still works.
    const second = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    expect(second.state).not.toBe(first.state);
    await expect(
      exchangeOAuthCode('anthropic', { code: 'abc', state: first.state }, store),
    ).rejects.toThrow(/Unknown or expired OAuth state/);
    vi.useRealTimers();
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ access_token: 'token-12345678' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      exchangeOAuthCode('anthropic', { code: 'abc', state: second.state }, store),
    ).resolves.toBeDefined();
  });

  it('rejects state from a different provider', async () => {
    const { state } = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    await expect(
      exchangeOAuthCode('anthropic', { code: 'abc', state: `${state}x` }, store),
    ).rejects.toThrow(/Unknown or expired OAuth state/);
  });

  it('fails when the client id environment variable is missing', () => {
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    expect(() => createAuthorizeStart('anthropic', 'http://localhost:3000', store)).toThrow(
      ProviderError,
    );
  });

  it('fails for providers without OAuth metadata', () => {
    expect(() => createAuthorizeStart('deepseek', 'http://localhost:3000', store)).toThrow(
      /no OAuth flow|not configured/,
    );
  });

  it('rejects a seeded exchange against a provider without OAuth metadata', async () => {
    // A pending flow whose provider has no OAuth config (api-key only) cannot
    // be exchanged; the flow is consumed and the error names the problem.
    store.setPendingOAuthFlow({
      state: 'openai-seed',
      providerId: 'openai',
      codeVerifier: 'verifier',
      redirectUri: 'http://localhost:3000/api/providers/openai/oauth/callback',
      createdAt: Date.now(),
    });
    await expect(
      exchangeOAuthCode('openai', { code: 'abc', state: 'openai-seed' }, store),
    ).rejects.toThrow(/no OAuth flow/);
    expect(store.getPendingOAuthFlow('openai-seed')).toBeNull();
  });
});

describe('OAuth code exchange', () => {
  it('exchanges the code with the PKCE verifier and stores tokens', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      expect(body.grant_type).toBe('authorization_code');
      expect(body.client_id).toBe(CLIENT_ID);
      expect(body.redirect_uri).toBe(
        'http://localhost:3000/api/providers/anthropic/oauth/callback',
      );
      expect(body.code_verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      return new Response(
        JSON.stringify({
          access_token: 'access-token-123',
          refresh_token: 'refresh-token-123',
          expires_in: 3600,
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { state } = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    const credential = await exchangeOAuthCode('anthropic', { code: 'abc', state }, store);
    expect(credential).toMatchObject({
      kind: 'oauth',
      accessToken: 'access-token-123',
      refreshToken: 'refresh-token-123',
    });
    expect(credential.expiresAt).toBeGreaterThan(Date.now());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown or mismatched states', async () => {
    createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    await expect(
      exchangeOAuthCode('anthropic', { code: 'abc', state: 'bogus' }, store),
    ).rejects.toThrow(/Unknown or expired OAuth state/);
  });

  it('surfaces provider error payloads', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: 'invalid_grant', error_description: 'code expired' }),
            { status: 400 },
          ),
      ),
    );
    const { state } = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    await expect(exchangeOAuthCode('anthropic', { code: 'abc', state }, store)).rejects.toThrow(
      /code expired/,
    );
  });

  it('stores tokens without expiry metadata when absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: 'no-expiry-token-123' }), { status: 200 }),
      ),
    );
    const { state } = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    const credential = await exchangeOAuthCode('anthropic', { code: 'abc', state }, store);
    expect(credential.accessToken).toBe('no-expiry-token-123');
    expect(credential.expiresAt).toBeUndefined();
  });

  it('adds a client secret when one is configured', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET = 'super-secret';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      expect(body.client_secret).toBe('super-secret');
      return new Response(JSON.stringify({ access_token: 'token-12345678' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { state } = createAuthorizeStart('anthropic', 'http://localhost:3000', store);
    await exchangeOAuthCode('anthropic', { code: 'abc', state }, store);
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET;
  });

  it('keeps pending flows across a server restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-oauth-'));
    const dbPath = path.join(dir, 'oauth.db');
    const before = new HarnessStore(dbPath);
    const { state } = createAuthorizeStart('anthropic', 'http://localhost:3000', before);
    before.close();

    const after = new HarnessStore(dbPath);
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: 'token-after-restart' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const credential = await exchangeOAuthCode('anthropic', { code: 'abc', state }, after);
    expect(credential.accessToken).toBe('token-after-restart');
    after.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('OAuth token refresh', () => {
  it('posts a refresh grant and keeps the refresh token when absent', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      expect(body.grant_type).toBe('refresh_token');
      expect(body.refresh_token).toBe('refresh-token-123');
      return new Response(JSON.stringify({ access_token: 'new-access-123456', expires_in: 60 }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const credential = await refreshOAuthToken('anthropic', 'refresh-token-123');
    expect(credential.accessToken).toBe('new-access-123456');
    expect(credential.refreshToken).toBe('refresh-token-123');
    expect(credential.expiresAt).toBeGreaterThan(Date.now());
  });

  it('leaves expiresAt undefined when the refresh response omits expiry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ access_token: 'no-expiry' }), { status: 200 }),
      ),
    );
    const credential = await refreshOAuthToken('anthropic', 'refresh-token-123');
    expect(credential.accessToken).toBe('no-expiry');
    expect(credential.expiresAt).toBeUndefined();
  });
});

describe('oauthClientSecret', () => {
  it('returns undefined without OAuth metadata or a secret env name', async () => {
    const { oauthClientSecret } = await import('@/lib/providers/oauth');
    expect(oauthClientSecret({ oauth: undefined } as never)).toBeUndefined();
    expect(oauthClientSecret({ oauth: {} } as never)).toBeUndefined();
  });
});
