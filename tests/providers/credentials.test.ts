import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessStore } from '@/lib/db';
import {
  assertCredentialShape,
  isAnyProviderConfigured,
  listConfiguredProviderIds,
  resolveProviderAuth,
  summarizeCredentials,
  testProviderConnection,
} from '@/lib/providers/credentials';
import { ProviderError } from '@/lib/providers/types';
import { listProviderPresets } from '@/lib/providers/registry';

vi.mock('@/lib/providers/oauth', async () => {
  const actual = (await vi.importActual('@/lib/providers/oauth')) as Record<string, unknown>;
  return {
    ...actual,
    refreshOAuthToken: vi.fn(async () => refreshedToken),
  };
});

let refreshedToken = { kind: 'oauth' as const, accessToken: ' refreshed-token-123456' };

const store = new HarnessStore(':memory:');

beforeEach(async () => {
  refreshedToken = { kind: 'oauth', accessToken: 'refreshed-token-12345678' };
  const oauth = await import('@/lib/providers/oauth');
  oauth.clearPendingFlows();
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.ZAI_API_KEY;
  delete process.env.ZHIPUAI_API_KEY;
  delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
});

afterEach(() => {
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.ZAI_API_KEY;
  delete process.env.ZHIPUAI_API_KEY;
  delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  vi.unstubAllGlobals();
});

describe('resolveProviderAuth', () => {
  it('reports Z.AI as unauthenticated without a key', async () => {
    const auth = await resolveProviderAuth(store, 'zai');
    expect(auth).toMatchObject({ kind: 'none', reason: /No credentials for Z.AI/ });
  });

  it('falls back to the expired token when the refreshed record is not OAuth', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-id-123';
    const expired = {
      kind: 'oauth' as const,
      accessToken: 'old-token-123456',
      refreshToken: 'refresh-123456',
      expiresAt: Date.now() - 1000,
    };
    let calls = 0;
    const fakeStore = {
      getProviderCredential: () =>
        ++calls === 1 ? expired : { kind: 'api-key' as const, apiKey: 'sk-other-123456' },
      setProviderCredential: () => undefined,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: 'new-token-123456', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const auth = await resolveProviderAuth(fakeStore as never, 'anthropic');
      expect(auth).toMatchObject({ kind: 'oauth', accessToken: 'old-token-123456' });
    } finally {
      delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    }
  });

  it('resolves the Z.AI env key as an environment credential', async () => {
    process.env.ZAI_API_KEY = 'zai-env-key-123456';
    const auth = await resolveProviderAuth(store, 'zai');
    expect(auth).toEqual({
      kind: 'api-key',
      apiKey: 'zai-env-key-123456',
      source: 'environment',
    });
  });

  it('summarizes Z.AI as none without a key', async () => {
    const summaries = summarizeCredentials(store);
    const zai = summaries.find((summary) => summary.providerId === 'zai')!;
    expect(zai.source).toBe('none');
    expect(zai.preview).toBeNull();
  });

  it('detects any-provider configuration from env keys and stored credentials', () => {
    const fresh = new HarnessStore(':memory:');
    const saved = new Map<string, string | undefined>();
    for (const key of listProviderPresets().flatMap((preset) => preset.envKeys)) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    try {
      expect(isAnyProviderConfigured(fresh)).toBe(false);
      process.env.ZAI_API_KEY = 'zai-env-key-123456';
      expect(isAnyProviderConfigured(fresh)).toBe(true);
      delete process.env.ZAI_API_KEY;
      fresh.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-stored-12345678' });
      expect(isAnyProviderConfigured(fresh)).toBe(true);
      fresh.deleteProviderCredential('deepseek');
      expect(isAnyProviderConfigured(fresh)).toBe(false);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fresh.close();
    }
  });

  it('lists configured providers in preset order, excluding credential-free presets', () => {
    const fresh = new HarnessStore(':memory:');
    const saved = new Map<string, string | undefined>();
    for (const key of listProviderPresets().flatMap((preset) => preset.envKeys)) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    try {
      // No env keys and no stored rows: ollama/custom need no credential
      // and must not count as configured.
      expect(listConfiguredProviderIds(fresh)).toEqual([]);
      process.env.ZAI_API_KEY = 'zai-env-key-123456';
      fresh.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-stored-12345678' });
      // Preset order (deepseek first-party before regional zai), not the
      // order credentials were provided in.
      expect(listConfiguredProviderIds(fresh)).toEqual(['deepseek', 'zai']);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fresh.close();
    }
  });

  it('prefers stored API keys over environment variables', async () => {
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-stored-12345678' });
    process.env.DEEPSEEK_API_KEY = 'sk-env-12345678';
    const auth = await resolveProviderAuth(store, 'deepseek');
    expect(auth).toEqual({ kind: 'api-key', apiKey: 'sk-stored-12345678', source: 'stored' });
    store.deleteProviderCredential('deepseek');
  });

  it('falls back to environment variables', async () => {
    process.env.DEEPSEEK_API_KEY = 'sk-env-12345678';
    const auth = await resolveProviderAuth(store, 'deepseek');
    expect(auth).toEqual({ kind: 'api-key', apiKey: 'sk-env-12345678', source: 'environment' });
  });

  it('returns none with a helpful reason when unauthenticated', async () => {
    const auth = await resolveProviderAuth(store, 'deepseek');
    expect(auth.kind).toBe('none');
    if (auth.kind === 'none') {
      expect(auth.reason).toContain('DEEPSEEK_API_KEY');
    }
  });

  it('allows credential-less local providers', async () => {
    const auth = await resolveProviderAuth(store, 'ollama');
    expect(auth).toMatchObject({ kind: 'none' });
  });

  it('refreshes expired OAuth tokens and persists the new token', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-id-123';
    store.setProviderCredential('anthropic', {
      kind: 'oauth',
      accessToken: 'expired-token-123456',
      refreshToken: 'refresh-token-123456',
      expiresAt: Date.now() - 1000,
    });
    const auth = await resolveProviderAuth(store, 'anthropic');
    expect(auth).toMatchObject({ kind: 'oauth', accessToken: 'refreshed-token-12345678' });
    const persisted = store.getProviderCredential('anthropic');
    expect(persisted).toMatchObject({ kind: 'oauth', accessToken: 'refreshed-token-12345678' });
    store.deleteProviderCredential('anthropic');
  });

  it('shares one in-flight refresh between concurrent runs', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-id-123';
    store.setProviderCredential('anthropic', {
      kind: 'oauth',
      accessToken: 'expired-token-123456',
      refreshToken: 'refresh-token-123456',
      expiresAt: Date.now() - 1000,
    });
    refreshedToken = { kind: 'oauth', accessToken: 'shared-refresh-123456' };
    const oauth = await import('@/lib/providers/oauth');
    vi.mocked(oauth.refreshOAuthToken).mockClear();
    const [first, second] = await Promise.all([
      resolveProviderAuth(store, 'anthropic'),
      resolveProviderAuth(store, 'anthropic'),
    ]);
    expect(oauth.refreshOAuthToken).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ kind: 'oauth', accessToken: 'shared-refresh-123456' });
    expect(second).toMatchObject({ kind: 'oauth', accessToken: 'shared-refresh-123456' });
    store.deleteProviderCredential('anthropic');
  });

  it('uses unexpired OAuth tokens without refreshing', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-id-123';
    store.setProviderCredential('anthropic', {
      kind: 'oauth',
      accessToken: 'valid-token-12345678',
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const auth = await resolveProviderAuth(store, 'anthropic');
    expect(auth).toMatchObject({ kind: 'oauth', accessToken: 'valid-token-12345678' });
    store.deleteProviderCredential('anthropic');
  });
});

describe('summarizeCredentials', () => {
  it('never leaks raw secrets', async () => {
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-super-secret-key' });
    const summaries = summarizeCredentials(store);
    const deepseek = summaries.find((summary) => summary.providerId === 'deepseek')!;
    expect(deepseek.source).toBe('stored');
    expect(deepseek.preview).toBe('sk-s…-key');
    expect(JSON.stringify(summaries)).not.toContain('sk-super-secret-key');
    store.deleteProviderCredential('deepseek');
  });

  it('marks environment sources', () => {
    process.env.OPENROUTER_API_KEY = 'or-env-key-123456';
    process.env.ZAI_API_KEY = 'zai-env-key-123456';
    const summaries = summarizeCredentials(store);
    const openrouter = summaries.find((summary) => summary.providerId === 'openrouter')!;
    expect(openrouter.source).toBe('environment');
    expect(openrouter.label).toBe('OPENROUTER_API_KEY');
    const zai = summaries.find((summary) => summary.providerId === 'zai')!;
    expect(zai.source).toBe('environment');
    expect(zai.label).toBe('ZAI_API_KEY');
    expect(zai.preview).not.toContain('zai-env-key-123456');
    const groq = summaries.find((summary) => summary.providerId === 'groq')!;
    expect(groq.source).toBe('none');
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.ZAI_API_KEY;
  });
});

describe('assertCredentialShape', () => {
  it('accepts api-key credentials', () => {
    const credential = assertCredentialShape({ kind: 'api-key', apiKey: 'sk-valid-key-123' });
    expect(credential).toEqual({ kind: 'api-key', apiKey: 'sk-valid-key-123', label: undefined });
    const labelled = assertCredentialShape({
      kind: 'api-key',
      apiKey: 'sk-valid-key-456',
      label: 'work',
    });
    expect(labelled).toMatchObject({ kind: 'api-key', label: 'work' });
  });

  it('accepts minimal oauth credentials without refresh metadata', () => {
    const credential = assertCredentialShape({ kind: 'oauth', accessToken: 'access-only-123' });
    expect(credential).toEqual({
      kind: 'oauth',
      accessToken: 'access-only-123',
      refreshToken: undefined,
      expiresAt: undefined,
      accountLabel: undefined,
    });
  });

  it('accepts oauth credentials with expiry metadata', () => {
    const credential = assertCredentialShape({
      kind: 'oauth',
      accessToken: 'access-token-123',
      refreshToken: 'refresh-token-123',
      expiresAt: 123,
      accountLabel: 'work',
    });
    expect(credential).toMatchObject({ kind: 'oauth', accountLabel: 'work' });
  });

  it('rejects malformed credentials', () => {
    expect(() => assertCredentialShape(null)).toThrow(ProviderError);
    expect(() => assertCredentialShape({ kind: 'api-key', apiKey: 'short' })).toThrow(
      /at least 8 characters/,
    );
    expect(() => assertCredentialShape({ kind: 'oauth', accessToken: 'short' })).toThrow(
      /access token/,
    );
    expect(() => assertCredentialShape({ kind: 'nope' })).toThrow(/api-key or oauth/);
  });
});

describe('testProviderConnection', () => {
  it('checks the Z.AI connection through its API key', async () => {
    const bad = await testProviderConnection(store, 'zai');
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain('ZAI_API_KEY');

    process.env.ZAI_API_KEY = 'zai-env-key-123456';
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('https://api.z.ai/api/paas/v4/models');
      return new Response(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const ok = await testProviderConnection(store, 'zai');
    expect(ok.ok).toBe(true);
    expect(ok.modelCount).toBe(1);
  });

  it('fails fast when unauthenticated', async () => {
    const result = await testProviderConnection(store, 'deepseek');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('DEEPSEEK_API_KEY');
  });

  it('reports credential-less providers as reachable', async () => {
    const result = await testProviderConnection(store, 'ollama');
    expect(result.ok).toBe(true);
  });

  it('lists models for OpenAI-compatible providers', async () => {
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-valid-key-123' });
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('https://api.deepseek.com/v1/models');
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await testProviderConnection(store, 'deepseek');
    expect(result.ok).toBe(true);
    expect(result.modelCount).toBe(1);
    store.deleteProviderCredential('deepseek');
  });

  it('omits the detail suffix when the error body cannot be read', async () => {
    process.env.ZAI_API_KEY = 'zai-env-key-123456';
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: false,
          status: 500,
          text: async () => {
            throw new Error('read failed');
          },
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await testProviderConnection(store, 'zai');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('HTTP 500');
    expect(result.detail).not.toContain('read failed');
  });

  it('reports no model count when the models body is not JSON', async () => {
    process.env.ZAI_API_KEY = 'zai-env-key-123456';
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('not json');
          },
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await testProviderConnection(store, 'zai');
    expect(result.ok).toBe(true);
    expect(result.modelCount).toBeUndefined();
  });

  it('uses Anthropic headers for the Anthropic provider', async () => {
    store.setProviderCredential('anthropic', { kind: 'api-key', apiKey: 'sk-ant-valid-123' });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.anthropic.com/v1/models');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-api-key')).toBe('sk-ant-valid-123');
      expect(headers.get('anthropic-version')).toBe('2023-06-01');
      expect(headers.get('Authorization')).toBeNull();
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await testProviderConnection(store, 'anthropic');
    expect(result.ok).toBe(true);
    store.deleteProviderCredential('anthropic');
  });

  it('uses bearer auth for stored OAuth tokens', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-id-123';
    store.setProviderCredential('anthropic', {
      kind: 'oauth',
      accessToken: 'access-token-123456',
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer access-token-123456');
      expect(headers.get('x-api-key')).toBeNull();
      return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-5-6' }] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await testProviderConnection(store, 'anthropic');
    expect(result.ok).toBe(true);
    expect(result.modelCount).toBe(1);
    store.deleteProviderCredential('anthropic');
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  });

  it('ignores empty environment variables and expired tokens without refresh config', async () => {
    process.env.DEEPSEEK_API_KEY = '   ';
    const auth = await resolveProviderAuth(store, 'deepseek');
    expect(auth.kind).toBe('none');
    delete process.env.DEEPSEEK_API_KEY;

    store.setProviderCredential('anthropic', {
      kind: 'oauth',
      accessToken: 'stale-token-12345678',
      refreshToken: 'refresh-token-123456',
      expiresAt: Date.now() - 1000,
    });
    const unrefreshed = await resolveProviderAuth(store, 'anthropic');
    expect(unrefreshed).toMatchObject({ kind: 'oauth', accessToken: 'stale-token-12345678' });
    store.deleteProviderCredential('anthropic');
  });

  it('handles empty error bodies and non-error rejections', async () => {
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-valid-key-123' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 502 })),
    );
    const emptyBody = await testProviderConnection(store, 'deepseek');
    expect(emptyBody.ok).toBe(false);
    expect(emptyBody.detail).toBe('DeepSeek returned HTTP 502');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject('network gone')),
    );
    const networkError = await testProviderConnection(store, 'deepseek');
    expect(networkError.ok).toBe(false);
    expect(networkError.detail).toBe('network gone');
    store.deleteProviderCredential('deepseek');
  });

  it('maps HTTP errors and network failures to ok:false', async () => {
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-valid-key-123' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    );
    const httpError = await testProviderConnection(store, 'deepseek');
    expect(httpError.ok).toBe(false);
    expect(httpError.detail).toContain('HTTP 500');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNRESET');
      }),
    );
    const networkError = await testProviderConnection(store, 'deepseek');
    expect(networkError.ok).toBe(false);
    expect(networkError.detail).toBe('ECONNRESET');
    store.deleteProviderCredential('deepseek');
  });
});

describe('OAuth account id and modelsUrl handling', () => {
  it('carries the ChatGPT account id through auth resolution', async () => {
    store.setProviderCredential('chatgpt', {
      kind: 'oauth',
      accessToken: 'chatgpt-access-123456',
      accountId: 'acct-7',
      expiresAt: Date.now() + 3600_000,
    });
    const auth = await resolveProviderAuth(store, 'chatgpt');
    expect(auth).toMatchObject({ kind: 'oauth', accountId: 'acct-7' });
    store.deleteProviderCredential('chatgpt');
  });

  it('skips the network probe for modelsUrl null presets', async () => {
    store.setProviderCredential('chatgpt', {
      kind: 'oauth',
      accessToken: 'chatgpt-access-123456',
      expiresAt: Date.now() + 3600_000,
    });
    const fetchMock = vi.fn(async () => {
      throw new Error('must not be called');
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await testProviderConnection(store, 'chatgpt');
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('No endpoint was probed');
    expect(fetchMock).not.toHaveBeenCalled();
    store.deleteProviderCredential('chatgpt');
  });

  it('sends static preset headers on the Copilot connection test', async () => {
    store.setProviderCredential('github-copilot', {
      kind: 'oauth',
      accessToken: 'copilot-token-123456',
      refreshToken: 'gh-token-123',
    });
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5.3-codex' }] }), { status: 200 });
      }),
    );
    const result = await testProviderConnection(store, 'github-copilot');
    expect(result.ok).toBe(true);
    expect(capturedUrl).toBe('https://api.githubcopilot.com/models');
    expect(capturedHeaders.get('editor-version')).toBe('vscode/1.95.0');
    expect(capturedHeaders.get('authorization')).toBe('Bearer copilot-token-123456');
    store.deleteProviderCredential('github-copilot');
  });

  it('names the panel action for oauth-only presets without credentials', async () => {
    const auth = await resolveProviderAuth(store, 'chatgpt');
    expect(auth.kind).toBe('none');
    if (auth.kind === 'none') expect(auth.reason).toContain('Providers panel');
  });

  it('preserves accountId in oauth credential shape validation', async () => {
    const { assertCredentialShape } = await import('@/lib/providers/credentials');
    const shaped = assertCredentialShape({
      kind: 'oauth',
      accessToken: 'access-token-123456',
      accountId: 'acct-shape',
    });
    expect(shaped).toMatchObject({ kind: 'oauth', accountId: 'acct-shape' });
  });
});
