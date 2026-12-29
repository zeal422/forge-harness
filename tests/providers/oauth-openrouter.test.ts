import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessStore } from '@/lib/db';
import { exchangeOAuthCode, startOAuthFlow } from '@/lib/providers/oauth';

const ORIGIN = 'http://localhost:3000';
let store: HarnessStore;

beforeEach(() => {
  store = new HarnessStore(':memory:');
});

afterEach(() => {
  store.close();
  vi.unstubAllGlobals();
});

describe('OpenRouter OAuth', () => {
  it('starts a client-less authorize URL carrying the generated state', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    const url = new URL(start.authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://openrouter.ai/auth');
    expect(url.searchParams.get('callback_url')).toBe(
      `${ORIGIN}/api/providers/openrouter/oauth/callback`,
    );
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(start.state);
    expect(url.searchParams.has('client_id')).toBe(false);
  });

  it('exchanges by provider and origin and stores an api-key credential', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    const row = store.getPendingOAuthFlow(start.state)!;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.code).toBe('or-code-123');
      expect(body.code_verifier).toBe(row.codeVerifier);
      expect(body.code_challenge_method).toBe('S256');
      expect(body).not.toHaveProperty('client_id');
      return new Response(JSON.stringify({ key: 'sk-or-test-key-123456' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const credential = await exchangeOAuthCode(
      'openrouter',
      { code: 'or-code-123', state: start.state },
      store,
      ORIGIN,
    );
    expect(credential).toEqual({
      kind: 'api-key',
      apiKey: 'sk-or-test-key-123456',
      label: 'OpenRouter OAuth',
    });
    expect(store.getPendingOAuthFlow(start.state)).toBeNull();
  });

  it('rejects a callback from a different origin and keeps the flow', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    await expect(
      exchangeOAuthCode(
        'openrouter',
        { code: 'x', state: start.state },
        store,
        'http://evil.example',
      ),
    ).rejects.toThrow(/Unknown or expired OAuth flow/);
    expect(store.getPendingOAuthFlow(start.state)).not.toBeNull();
  });

  it('consumes the flow before exchange so failures cannot replay the code', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'bad code' }), { status: 400 })),
    );
    await expect(
      exchangeOAuthCode('openrouter', { code: 'bad', state: start.state }, store, ORIGIN),
    ).rejects.toThrow(/bad code/);
    await expect(
      exchangeOAuthCode('openrouter', { code: 'bad', state: start.state }, store, ORIGIN),
    ).rejects.toThrow(/Unknown or expired OAuth flow/);
  });

  it('replaces the prior flow for the same origin on a new start', async () => {
    const first = await startOAuthFlow('openrouter', ORIGIN, store);
    const second = await startOAuthFlow('openrouter', ORIGIN, store);
    if (first.kind !== 'redirect' || second.kind !== 'redirect') throw new Error('expected');
    expect(store.getPendingOAuthFlow(first.state)).toBeNull();
    expect(store.getPendingOAuthFlow(second.state)).not.toBeNull();
  });
});
describe('OpenRouter exchange error shapes', () => {
  it('surfaces object-shaped errors', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'obj bad' } }), { status: 400 }),
      ),
    );
    await expect(
      exchangeOAuthCode('openrouter', { code: 'x', state: start.state }, store, ORIGIN),
    ).rejects.toThrow(/obj bad/);
  });

  it('falls back to the HTTP status for empty error bodies', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 400 })),
    );
    await expect(
      exchangeOAuthCode('openrouter', { code: 'x', state: start.state }, store, ORIGIN),
    ).rejects.toThrow(/returned 400/);
  });
});
describe('OpenRouter stale callbacks', () => {
  it('rejects a replaced flow state without touching the active flow', async () => {
    const first = await startOAuthFlow('openrouter', ORIGIN, store);
    const second = await startOAuthFlow('openrouter', ORIGIN, store);
    if (first.kind !== 'redirect' || second.kind !== 'redirect') throw new Error('expected');
    await expect(
      exchangeOAuthCode('openrouter', { code: 'stale-code', state: first.state }, store, ORIGIN),
    ).rejects.toThrow(/Unknown or expired OAuth flow/);
    expect(store.getPendingOAuthFlow(second.state)).not.toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ key: 'sk-or-second-key-12345' }))),
    );
    const credential = await exchangeOAuthCode(
      'openrouter',
      { code: 'fresh-code', state: second.state },
      store,
      ORIGIN,
    );
    expect(credential).toMatchObject({ kind: 'api-key', apiKey: 'sk-or-second-key-12345' });
  });

  it('rejects exchanges with a missing state', async () => {
    await startOAuthFlow('openrouter', ORIGIN, store);
    await expect(exchangeOAuthCode('openrouter', { code: 'x' }, store, ORIGIN)).rejects.toThrow(
      /Unknown or expired OAuth flow/,
    );
  });
});
describe('OpenRouter superseded exchanges', () => {
  it('rejects a delayed exchange superseded by a newer login without overwriting its credential', async () => {
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((resolve) => (releaseA = resolve));
    let markStarted: () => void = () => undefined;
    const startedA = new Promise<void>((resolve) => (markStarted = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { code: string };
        if (body.code === 'a-code') {
          markStarted();
          await gateA;
          return new Response(JSON.stringify({ key: 'sk-or-a-key-123456' }));
        }
        return new Response(JSON.stringify({ key: 'sk-or-b-key-123456' }));
      }),
    );
    const first = await startOAuthFlow('openrouter', ORIGIN, store);
    if (first.kind !== 'redirect') throw new Error('expected redirect');
    const exchangeA = exchangeOAuthCode(
      'openrouter',
      { code: 'a-code', state: first.state },
      store,
      ORIGIN,
    );
    await startedA;
    const second = await startOAuthFlow('openrouter', ORIGIN, store);
    if (second.kind !== 'redirect') throw new Error('expected redirect');
    const credentialB = await exchangeOAuthCode(
      'openrouter',
      { code: 'b-code', state: second.state },
      store,
      ORIGIN,
    );
    store.setProviderCredential('openrouter', credentialB);
    releaseA();
    await expect(exchangeA).rejects.toThrow(/Unknown or expired OAuth flow/);
    expect(store.getProviderCredential('openrouter')).toMatchObject({
      kind: 'api-key',
      apiKey: 'sk-or-b-key-123456',
    });
  });
});

describe('OpenRouter seeded exchanges', () => {
  it('adopts a directly seeded pending row with no current-attempt marker', async () => {
    store.setPendingOAuthFlow({
      state: 'seeded-state',
      providerId: 'openrouter',
      codeVerifier: 'seeded-verifier',
      redirectUri: `${ORIGIN}/api/providers/openrouter/oauth/callback`,
      createdAt: Date.now(),
      flowKind: 'redirect',
      appOrigin: ORIGIN,
      deviceCode: null,
      intervalMs: null,
      expiresAt: Date.now() + 600_000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ key: 'sk-or-seeded-key-12345' }))),
    );
    const credential = await exchangeOAuthCode(
      'openrouter',
      { code: 'seeded-code', state: 'seeded-state' },
      store,
      ORIGIN,
    );
    expect(credential).toMatchObject({ kind: 'api-key', apiKey: 'sk-or-seeded-key-12345' });
  });
});

describe('OpenRouter atomic redemption', () => {
  it('rejects when consumption loses the race after origin validation', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    const fetchMock = vi.fn(async () => {
      throw new Error('must not fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    const spy = vi.spyOn(store, 'consumePendingOAuthFlow').mockReturnValueOnce(null);
    try {
      await expect(
        exchangeOAuthCode('openrouter', { code: 'x', state: start.state }, store, ORIGIN),
      ).rejects.toThrow(/Unknown or expired OAuth flow/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('OpenRouter entry ownership', () => {
  it('rejects a seeded exchange that is not the current attempt after a start', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    store.setPendingOAuthFlow({
      state: 'seeded-other-state',
      providerId: 'openrouter',
      codeVerifier: 'seeded-verifier',
      redirectUri: `${ORIGIN}/api/providers/openrouter/oauth/callback`,
      createdAt: Date.now(),
      flowKind: 'redirect',
      appOrigin: ORIGIN,
      deviceCode: null,
      intervalMs: null,
      expiresAt: Date.now() + 600_000,
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ key: 'sk-or-x' })));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      exchangeOAuthCode('openrouter', { code: 'x', state: 'seeded-other-state' }, store, ORIGIN),
    ).rejects.toThrow(/Unknown or expired OAuth flow/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects exchanges that omit state or origin at dispatch', async () => {
    await expect(exchangeOAuthCode('openrouter', { code: 'x' }, store)).rejects.toThrow(
      /Unknown or expired OAuth flow/,
    );
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    await expect(
      exchangeOAuthCode('openrouter', { code: 'x', state: start.state }, store),
    ).rejects.toThrow(/Unknown or expired OAuth flow/);
  });
});

describe('OpenRouter non-JSON token response', () => {
  it('fails the exchange when the key endpoint returns HTML', async () => {
    const start = await startOAuthFlow('openrouter', ORIGIN, store);
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<html><body>Bad Gateway</body></html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
    );
    await expect(
      exchangeOAuthCode('openrouter', { code: 'x', state: start.state }, store, ORIGIN),
    ).rejects.toThrow(/Key endpoint returned 502/);
    expect(store.getPendingOAuthFlow(start.state)).toBeNull();
    expect(store.getProviderCredential('openrouter')).toBeNull();
  });
});
