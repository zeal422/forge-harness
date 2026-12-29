import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessStore } from '@/lib/db';
import {
  exchangeOAuthCode,
  pollCopilotDeviceFlow,
  refreshOAuthToken,
  startOAuthFlow,
  stopChatGPTLoopbackListener,
} from '@/lib/providers/oauth';
import { COPILOT_TOKEN_EXCHANGE_URL } from '@/lib/providers/oauth-copilot';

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

describe('GitHub Copilot device flow', () => {
  const deviceStartBody = {
    device_code: 'device-code-123',
    user_code: '1234-ABCD',
    verification_uri: 'https://github.com/login/device',
    expires_in: 900,
    interval: 5,
  };

  function stubCopilotFetch(handlers: {
    onToken?: (call: number) => Response | Promise<Response>;
    onExchange?: () => Response;
  }): ReturnType<typeof vi.fn> {
    let tokenCalls = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('github.com/login/device/code')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.client_id).toBe('Iv1.b507a08c87ecfe98');
        expect(body.scope).toBe('read:user');
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBeNull();
        return new Response(JSON.stringify(deviceStartBody), { status: 200 });
      }
      if (target.includes('github.com/login/oauth/access_token')) {
        tokenCalls += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.grant_type).toBe('urn:ietf:params:oauth:grant-type:device_code');
        expect(body.device_code).toBe('device-code-123');
        return handlers.onToken ? handlers.onToken(tokenCalls) : new Response('{}');
      }
      if (target === COPILOT_TOKEN_EXCHANGE_URL) {
        return handlers.onExchange
          ? handlers.onExchange()
          : new Response(JSON.stringify({ token: 'copilot-token-123', expires_at: 1893456000 }));
      }
      throw new Error(`unexpected fetch ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('starts a device flow and never returns the device code', async () => {
    stubCopilotFetch({});
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    expect(start).toMatchObject({
      kind: 'device',
      userCode: '1234-ABCD',
      verificationUri: 'https://github.com/login/device',
      intervalMs: 5000,
      expiresInMs: 900_000,
    });
    if (start.kind !== 'device') throw new Error('expected device');
    expect(JSON.stringify(start)).not.toContain('device-code-123');
    const row = store.getPendingOAuthFlow(start.state)!;
    expect(row).toMatchObject({ flowKind: 'device', deviceCode: 'device-code-123' });
    expect(row.codeVerifier).toBeNull();
  });

  it('polls pending and slow_down, raising the stored interval', async () => {
    stubCopilotFetch({
      onToken: (call) =>
        new Response(
          JSON.stringify(call === 1 ? { error: 'authorization_pending' } : { error: 'slow_down' }),
        ),
    });
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (start.kind !== 'device') throw new Error('expected device');
    await expect(pollCopilotDeviceFlow('github-copilot', start.state, store)).resolves.toEqual({
      status: 'pending',
      intervalMs: 5000,
    });
    await expect(pollCopilotDeviceFlow('github-copilot', start.state, store)).resolves.toEqual({
      status: 'slow_down',
      intervalMs: 10000,
    });
    expect(store.getPendingOAuthFlow(start.state)?.intervalMs).toBe(10000);
  });

  it('connects via the Copilot exchange and stores both tokens', async () => {
    const fetchMock = stubCopilotFetch({
      onToken: () => new Response(JSON.stringify({ access_token: 'gh-token-123' })),
      onExchange: () => {
        return new Response(JSON.stringify({ token: 'copilot-token-123', expires_at: 1893456000 }));
      },
    });
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (start.kind !== 'device') throw new Error('expected device');
    await expect(pollCopilotDeviceFlow('github-copilot', start.state, store)).resolves.toEqual({
      status: 'connected',
    });
    expect(store.getPendingOAuthFlow(start.state)).toBeNull();
    const stored = store.getProviderCredential('github-copilot');
    expect(stored).toMatchObject({
      kind: 'oauth',
      accessToken: 'copilot-token-123',
      refreshToken: 'gh-token-123',
      expiresAt: 1893456000 * 1000,
      accountLabel: 'GitHub Copilot',
    });
    const exchangeCall = fetchMock.mock.calls.find(
      ([url]) => String(url) === COPILOT_TOKEN_EXCHANGE_URL,
    );
    const headers = new Headers(exchangeCall![1]?.headers);
    expect(headers.get('authorization')).toBe('token gh-token-123');
    expect(headers.get('editor-version')).toBe('vscode/1.95.0');
    expect(headers.get('user-agent')).toBe('GitHubCopilotChat/0.22.0');
  });

  it('deletes the pending row before a failing Copilot exchange', async () => {
    stubCopilotFetch({
      onToken: () => new Response(JSON.stringify({ access_token: 'gh-token-123' })),
      onExchange: () => new Response('nope', { status: 500 }),
    });
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (start.kind !== 'device') throw new Error('expected device');
    await expect(pollCopilotDeviceFlow('github-copilot', start.state, store)).rejects.toThrow(
      /Copilot token exchange failed/,
    );
    expect(store.getPendingOAuthFlow(start.state)).toBeNull();
    expect(store.getProviderCredential('github-copilot')).toBeNull();
  });

  it('dedupes concurrent polls for the same state', async () => {
    let tokenCalls = 0;
    stubCopilotFetch({
      onToken: async () => {
        tokenCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(JSON.stringify({ access_token: 'gh-token-123' }));
      },
    });
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (start.kind !== 'device') throw new Error('expected device');
    const [first, second] = await Promise.all([
      pollCopilotDeviceFlow('github-copilot', start.state, store),
      pollCopilotDeviceFlow('github-copilot', start.state, store),
    ]);
    expect(first).toEqual({ status: 'connected' });
    expect(second).toEqual({ status: 'connected' });
    expect(tokenCalls).toBe(1);
  });

  it('deletes the row and errors on access_denied', async () => {
    stubCopilotFetch({
      onToken: () => new Response(JSON.stringify({ error: 'access_denied' })),
    });
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (start.kind !== 'device') throw new Error('expected device');
    await expect(pollCopilotDeviceFlow('github-copilot', start.state, store)).rejects.toThrow(
      /was denied/,
    );
    expect(store.getPendingOAuthFlow(start.state)).toBeNull();
  });

  it('refreshes by re-exchanging the stored GitHub token', async () => {
    stubCopilotFetch({
      onExchange: () => {
        return new Response(JSON.stringify({ token: 'copilot-token-new', expires_at: 1893459999 }));
      },
    });
    const credential = await refreshOAuthToken('github-copilot', {
      kind: 'oauth',
      accessToken: 'copilot-token-old',
      refreshToken: 'gh-token-123',
    });
    expect(credential).toMatchObject({
      accessToken: 'copilot-token-new',
      refreshToken: 'gh-token-123',
      expiresAt: 1893459999 * 1000,
    });
  });
});

describe('pending flow expiry', () => {
  it('rejects and deletes expired rows at lookup', async () => {
    store.setPendingOAuthFlow({
      state: 'expired-state',
      providerId: 'anthropic',
      codeVerifier: 'verifier',
      redirectUri: 'http://localhost:3000/cb',
      createdAt: Date.now() - 60_000,
      flowKind: 'redirect',
      appOrigin: ORIGIN,
      deviceCode: null,
      intervalMs: null,
      expiresAt: Date.now() - 1,
    });
    expect(store.getPendingOAuthFlow('expired-state')).toBeNull();
    store.setPendingOAuthFlow({
      state: 'legacy-expired',
      providerId: 'anthropic',
      codeVerifier: 'verifier',
      redirectUri: 'http://localhost:3000/cb',
      createdAt: Date.now() - 11 * 60 * 1000,
      flowKind: 'redirect',
      appOrigin: null,
      deviceCode: null,
      intervalMs: null,
      expiresAt: null,
    });
    expect(store.getPendingOAuthFlow('legacy-expired')).toBeNull();
  });
});

describe('OAuth failure branches', () => {
  it('rejects refresh without a stored refresh token at the core entry', async () => {
    await expect(
      refreshOAuthToken('anthropic', { kind: 'oauth', accessToken: 'old-access-123456' }),
    ).rejects.toThrow(/refresh needs the stored refresh token/);
  });

  it('omits client_id when no client id resolves', async () => {
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).not.toHaveProperty('client_id');
      return new Response(JSON.stringify({ access_token: 'new-access-123456' }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const credential = await refreshOAuthToken('anthropic', {
      kind: 'oauth',
      accessToken: 'old-access-123456',
      refreshToken: 'refresh-token-123',
    });
    expect(credential.accessToken).toBe('new-access-123456');
  });

  it('rejects exchange for a device-flow state through the standard path', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              device_code: 'device-code-123',
              user_code: '1234-ABCD',
              verification_uri: 'https://github.com/login/device',
              expires_in: 900,
              interval: 5,
            }),
            { status: 200 },
          ),
      ),
    );
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (start.kind !== 'device') throw new Error('expected device');
    await expect(
      exchangeOAuthCode('github-copilot', { code: 'x', state: start.state }, store),
    ).rejects.toThrow(/Unknown or expired OAuth state/);
  });

  it('rejects exchange when the pending row has no redirect uri', async () => {
    store.setPendingOAuthFlow({
      state: 'no-redirect',
      providerId: 'anthropic',
      codeVerifier: 'verifier',
      redirectUri: null,
      createdAt: Date.now(),
      flowKind: 'redirect',
      appOrigin: ORIGIN,
      deviceCode: null,
      intervalMs: null,
      expiresAt: Date.now() + 600_000,
    });
    await expect(
      exchangeOAuthCode('anthropic', { code: 'x', state: 'no-redirect' }, store),
    ).rejects.toThrow(/Unknown or expired OAuth state/);
  });

  it('resolves client ids from builtin, env, or neither', async () => {
    const { resolveOAuthClientId } = await import('@/lib/providers/oauth-token');
    const { requireProviderPreset } = await import('@/lib/providers/registry');
    expect(resolveOAuthClientId(requireProviderPreset('deepseek'))).toBeUndefined();
    expect(resolveOAuthClientId(requireProviderPreset('chatgpt'))).toBe(
      'app_EMoamEEZ73f0CkXaXp7hrann',
    );
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    expect(resolveOAuthClientId(requireProviderPreset('anthropic'))).toBeUndefined();
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'env-client-id';
    expect(resolveOAuthClientId(requireProviderPreset('anthropic'))).toBe('env-client-id');
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  });
});

describe('Copilot failure branches', () => {
  function seedDevice(state: string, intervalMs: number | null): void {
    store.setPendingOAuthFlow({
      state,
      providerId: 'github-copilot',
      codeVerifier: null,
      redirectUri: null,
      createdAt: Date.now(),
      flowKind: 'device',
      appOrigin: ORIGIN,
      deviceCode: 'device-code-123',
      intervalMs,
      expiresAt: Date.now() + 900_000,
    });
  }

  it('surfaces device-code request failures with provider detail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error_description: 'bad client' }), { status: 400 }),
      ),
    );
    await expect(startOAuthFlow('github-copilot', ORIGIN, store)).rejects.toThrow(/bad client/);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('oops', { status: 500 })),
    );
    await expect(startOAuthFlow('github-copilot', ORIGIN, store)).rejects.toThrow(/HTTP 500/);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'slow_down' }), { status: 400 })),
    );
    await expect(startOAuthFlow('github-copilot', ORIGIN, store)).rejects.toThrow(/slow_down/);
  });

  it('defaults the poll interval when the provider omits it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              device_code: 'device-code-123',
              user_code: '1234-ABCD',
              verification_uri: 'https://github.com/login/device',
              expires_in: 900,
            }),
            { status: 200 },
          ),
      ),
    );
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    expect(start).toMatchObject({ kind: 'device', intervalMs: 5000 });
  });

  it('rejects polls for unknown states', async () => {
    await expect(pollCopilotDeviceFlow('github-copilot', 'nope', store)).rejects.toThrow(
      /Unknown or expired OAuth flow/,
    );
  });

  it('defaults pending and slow_down intervals when unset', async () => {
    seedDevice('null-interval', null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'authorization_pending' }))),
    );
    await expect(pollCopilotDeviceFlow('github-copilot', 'null-interval', store)).resolves.toEqual({
      status: 'pending',
      intervalMs: 5000,
    });
    seedDevice('null-interval', null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'slow_down' }))),
    );
    await expect(pollCopilotDeviceFlow('github-copilot', 'null-interval', store)).resolves.toEqual({
      status: 'slow_down',
      intervalMs: 10000,
    });
  });

  it('errors and deletes the row on expired_token', async () => {
    seedDevice('expired-token', 5000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'expired_token' }))),
    );
    await expect(pollCopilotDeviceFlow('github-copilot', 'expired-token', store)).rejects.toThrow(
      /expired/,
    );
    expect(store.getPendingOAuthFlow('expired-token')).toBeNull();
  });

  it('surfaces other GitHub poll errors and keeps the row', async () => {
    seedDevice('bad-code', 5000);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: 'bad_verification_code', error_description: 'bad code' }),
          ),
      ),
    );
    await expect(pollCopilotDeviceFlow('github-copilot', 'bad-code', store)).rejects.toThrow(
      /bad code/,
    );
    expect(store.getPendingOAuthFlow('bad-code')).not.toBeNull();
  });

  it('stores no expiry when the Copilot exchange omits expires_at', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ token: 'copilot-token-noexp' }))),
    );
    const credential = await refreshOAuthToken('github-copilot', {
      kind: 'oauth',
      accessToken: 'copilot-token-old',
      refreshToken: 'gh-token-123',
    });
    expect(credential.accessToken).toBe('copilot-token-noexp');
    expect(credential.expiresAt).toBeUndefined();
  });
});

describe('remaining OAuth branches', () => {
  it('rejects ChatGPT exchange for unknown or missing states', async () => {
    await expect(
      exchangeOAuthCode('chatgpt', { code: 'abc', state: 'bogus-state' }, store),
    ).rejects.toThrow(/Unknown or expired OAuth state/);
    await expect(exchangeOAuthCode('chatgpt', { code: 'abc' }, store)).rejects.toThrow(
      /Unknown or expired OAuth state/,
    );
  });

  it('rejects standard exchange without a state parameter', async () => {
    await expect(exchangeOAuthCode('anthropic', { code: 'abc' }, store)).rejects.toThrow(
      /Unknown or expired OAuth state/,
    );
  });

  it('rejects starting flows that are unavailable or have no OAuth', async () => {
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    await expect(startOAuthFlow('anthropic', ORIGIN, store)).rejects.toThrow(/not configured/);
    await expect(startOAuthFlow('deepseek', ORIGIN, store)).rejects.toThrow(/not configured/);
  });

  it('falls back to the stored account id for empty-string JWT claims', async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const token = `${encode({ alg: 'none' })}.${encode({
      'https://api.openai.com/auth': { chatgpt_account_id: '' },
    })}.sig`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ access_token: token }), { status: 200 })),
    );
    const credential = await refreshOAuthToken('chatgpt', {
      kind: 'oauth',
      accessToken: 'old-access',
      refreshToken: 'old-refresh-123',
      accountId: 'acct-keep',
    });
    expect(credential.accountId).toBe('acct-keep');
  });

  it('surfaces Copilot poll errors without a description', async () => {
    const seed = (state: string) =>
      store.setPendingOAuthFlow({
        state,
        providerId: 'github-copilot',
        codeVerifier: null,
        redirectUri: null,
        createdAt: Date.now(),
        flowKind: 'device',
        appOrigin: ORIGIN,
        deviceCode: 'device-code-123',
        intervalMs: 5000,
        expiresAt: Date.now() + 900_000,
      });
    seed('err-only');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'temporarily_unavailable' }))),
    );
    await expect(pollCopilotDeviceFlow('github-copilot', 'err-only', store)).rejects.toThrow(
      /temporarily_unavailable/,
    );
    seed('err-only');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 })),
    );
    await expect(pollCopilotDeviceFlow('github-copilot', 'err-only', store)).rejects.toThrow(
      /HTTP 502/,
    );
  });
});

describe('Copilot superseded poll attempts', () => {
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }

  function stubRaceFetch(handlers: {
    onTokenA: () => Promise<Response>;
    onExchangeA: () => Promise<Response>;
  }): void {
    let deviceCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('github.com/login/device/code')) {
          deviceCalls += 1;
          return new Response(
            JSON.stringify({
              device_code: `device-${deviceCalls}`,
              user_code: '1234-ABCD',
              verification_uri: 'https://github.com/login/device',
              expires_in: 900,
              interval: 5,
            }),
          );
        }
        if (target.includes('github.com/login/oauth/access_token')) {
          const body = JSON.parse(String(init?.body)) as { device_code: string };
          if (body.device_code === 'device-1') return handlers.onTokenA();
          return new Response(JSON.stringify({ access_token: 'gh-b' }));
        }
        if (target === COPILOT_TOKEN_EXCHANGE_URL) {
          const auth = new Headers(init?.headers).get('authorization');
          if (auth === 'token gh-a') return handlers.onExchangeA();
          return new Response(JSON.stringify({ token: 'copilot-b', expires_at: 1893456000 }));
        }
        throw new Error(`unexpected fetch ${target}`);
      }),
    );
  }

  it('rejects a poll superseded during the GitHub token call without overwriting B', async () => {
    const gate = deferred();
    const started = deferred();
    stubRaceFetch({
      onTokenA: async () => {
        started.resolve();
        await gate.promise;
        return new Response(JSON.stringify({ access_token: 'gh-a' }));
      },
      onExchangeA: async () =>
        new Response(JSON.stringify({ token: 'copilot-a', expires_at: 1893456000 })),
    });
    const startA = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (startA.kind !== 'device') throw new Error('expected device');
    const pollA = pollCopilotDeviceFlow('github-copilot', startA.state, store);
    await started.promise;
    const startB = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (startB.kind !== 'device') throw new Error('expected device');
    await expect(pollCopilotDeviceFlow('github-copilot', startB.state, store)).resolves.toEqual({
      status: 'connected',
    });
    expect(store.getProviderCredential('github-copilot')).toMatchObject({
      accessToken: 'copilot-b',
    });
    gate.resolve();
    await expect(pollA).rejects.toThrow(/Unknown or expired OAuth flow/);
    expect(store.getProviderCredential('github-copilot')).toMatchObject({
      accessToken: 'copilot-b',
      refreshToken: 'gh-b',
    });
  });

  it('rejects a poll superseded during the Copilot exchange without overwriting B', async () => {
    const gate = deferred();
    const started = deferred();
    stubRaceFetch({
      onTokenA: async () => new Response(JSON.stringify({ access_token: 'gh-a' })),
      onExchangeA: async () => {
        started.resolve();
        await gate.promise;
        return new Response(JSON.stringify({ token: 'copilot-a', expires_at: 1893456000 }));
      },
    });
    const startA = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (startA.kind !== 'device') throw new Error('expected device');
    const pollA = pollCopilotDeviceFlow('github-copilot', startA.state, store);
    await started.promise;
    const startB = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (startB.kind !== 'device') throw new Error('expected device');
    await expect(pollCopilotDeviceFlow('github-copilot', startB.state, store)).resolves.toEqual({
      status: 'connected',
    });
    gate.resolve();
    await expect(pollA).rejects.toThrow(/Unknown or expired OAuth flow/);
    expect(store.getProviderCredential('github-copilot')).toMatchObject({
      accessToken: 'copilot-b',
    });
  });

  it('preserves the stored account id when Copilot refresh omits account metadata', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ token: 'copilot-token-new', expires_at: 1893459999 })),
      ),
    );
    const credential = await refreshOAuthToken('github-copilot', {
      kind: 'oauth',
      accessToken: 'copilot-token-old',
      refreshToken: 'gh-token-123',
      accountId: 'acct-copilot',
    });
    expect(credential.accountId).toBe('acct-copilot');
  });

  it('honors a new ChatGPT account id claim on refresh', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: fakeJwt('acct-new') }), { status: 200 }),
      ),
    );
    const credential = await refreshOAuthToken('chatgpt', {
      kind: 'oauth',
      accessToken: 'old-access',
      refreshToken: 'old-refresh-123',
      accountId: 'acct-old',
    });
    expect(credential.accountId).toBe('acct-new');
  });
});

describe('Copilot atomic consumption', () => {
  it('rejects without exchanging when the pending row was already consumed', async () => {
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    if (start.kind !== 'device') throw new Error('expected device');
    let exchangeCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('github.com/login/oauth/access_token')) {
          // Simulate a concurrent consumer redeeming the flow first.
          store.consumePendingOAuthFlow(start.state);
          return new Response(JSON.stringify({ access_token: 'gh-token-123' }));
        }
        if (String(url) === COPILOT_TOKEN_EXCHANGE_URL) {
          exchangeCalls += 1;
          return new Response(JSON.stringify({ token: 'copilot-token-123' }));
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    await expect(pollCopilotDeviceFlow('github-copilot', start.state, store)).rejects.toThrow(
      /Unknown or expired OAuth flow/,
    );
    expect(exchangeCalls).toBe(0);
    expect(store.getProviderCredential('github-copilot')).toBeNull();
  });
});

describe('OAuth callback page on Vercel', () => {
  it('stamps the boot id header only in a Vercel deployment', async () => {
    const { renderOAuthCallback } = await import('@/lib/providers/oauth-callback-html');
    const savedVercel = process.env.VERCEL;
    const savedEnv = process.env.VERCEL_ENV;
    try {
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      const local = renderOAuthCallback('openrouter', true, 'connected');
      expect(local.headers.get('x-forge-boot-id')).toBeNull();

      process.env.VERCEL = '1';
      process.env.VERCEL_ENV = 'production';
      const vercel = renderOAuthCallback('openrouter', true, 'connected');
      expect(vercel.headers.get('x-forge-boot-id')).toBeTruthy();
      expect(vercel.headers.get('cache-control')).toContain('no-store');
    } finally {
      if (savedVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = savedVercel;
      if (savedEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = savedEnv;
    }
  });
});
