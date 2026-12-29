import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getStore, resetStoreForTests } from '@/lib/db';
import { POST as startPOST } from '@/app/api/providers/[id]/oauth/start/route';
import { GET as callbackGET } from '@/app/api/providers/[id]/oauth/callback/route';
import { POST as pollPOST } from '@/app/api/providers/[id]/oauth/poll/route';
import { createAuthorizeStart } from '@/lib/providers/oauth';
import { GET as configGET } from '@/app/api/config/route';
import { GET as providersGET } from '@/app/api/providers/route';
import { startOpenRouterFlow } from '@/lib/providers/oauth-openrouter';

const ORIGIN = 'http://localhost:3000';
let dir: string;

function postRequest(url: string, body?: unknown, origin: string | null = ORIGIN): Request {
  const headers: Record<string, string> = {};
  if (origin) headers.origin = origin;
  return new Request(url, {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

let inheritedAnthropicClientId: string | undefined;
let hadInheritedAnthropicClientId = false;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-api-oauth-'));
  process.env.HARNESS_DB = path.join(dir, 'harness.db');
  // Isolate from an inherited operator client id so the unconfigured
  // Anthropic start test stays hermetic; restored in afterEach.
  hadInheritedAnthropicClientId = 'FORGE_ANTHROPIC_OAUTH_CLIENT_ID' in process.env;
  inheritedAnthropicClientId = process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  resetStoreForTests();
});

afterEach(() => {
  resetStoreForTests();
  delete process.env.HARNESS_DB;
  if (hadInheritedAnthropicClientId) {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = inheritedAnthropicClientId;
  } else {
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  }
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('OAuth start route', () => {
  it('starts a Copilot device flow without leaking the device code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              device_code: 'device-secret-123',
              user_code: '1234-ABCD',
              verification_uri: 'https://github.com/login/device',
              expires_in: 900,
              interval: 5,
            }),
            { status: 200 },
          ),
      ),
    );
    const res = await startPOST(postRequest(`${ORIGIN}/api/providers/github-copilot/oauth/start`), {
      params: Promise.resolve({ id: 'github-copilot' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ kind: 'device', userCode: '1234-ABCD', intervalMs: 5000 });
    expect(JSON.stringify(body)).not.toContain('device-secret-123');
  });

  it('rejects cross-origin starts', async () => {
    const res = await startPOST(
      postRequest(
        `${ORIGIN}/api/providers/github-copilot/oauth/start`,
        undefined,
        'http://evil.example',
      ),
      { params: Promise.resolve({ id: 'github-copilot' }) },
    );
    expect(res.status).toBe(403);
  });

  it('rejects unknown providers and unconfigured flows', async () => {
    const unknown = await startPOST(postRequest(`${ORIGIN}/api/providers/nope/oauth/start`), {
      params: Promise.resolve({ id: 'nope' }),
    });
    expect(unknown.status).toBe(404);
    const unconfigured = await startPOST(
      postRequest(`${ORIGIN}/api/providers/anthropic/oauth/start`),
      { params: Promise.resolve({ id: 'anthropic' }) },
    );
    expect(unconfigured.status).toBe(400);
  });
});

describe('OAuth poll route', () => {
  function seedDeviceFlow(state: string): void {
    getStore().setPendingOAuthFlow({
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
  }

  it('returns pending from the GitHub token endpoint', async () => {
    seedDeviceFlow('poll-state');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'authorization_pending' }))),
    );
    const res = await pollPOST(
      postRequest(`${ORIGIN}/api/providers/github-copilot/oauth/poll`, { state: 'poll-state' }),
      { params: Promise.resolve({ id: 'github-copilot' }) },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'pending', intervalMs: 5000 });
  });

  it('rejects non-device providers and missing state', async () => {
    seedDeviceFlow('poll-state');
    const wrong = await pollPOST(
      postRequest(`${ORIGIN}/api/providers/anthropic/oauth/poll`, { state: 'poll-state' }),
      { params: Promise.resolve({ id: 'anthropic' }) },
    );
    expect(wrong.status).toBe(400);
    const missing = await pollPOST(
      postRequest(`${ORIGIN}/api/providers/github-copilot/oauth/poll`, {}),
      { params: Promise.resolve({ id: 'github-copilot' }) },
    );
    expect(missing.status).toBe(400);
  });
});

describe('OAuth callback route', () => {
  it('completes an OpenRouter callback matched by state and server-derived origin', async () => {
    const start = startOpenRouterFlow('openrouter', ORIGIN, getStore());
    const authorizeUrl = new URL(start.authorizeUrl);
    const callbackUrl = authorizeUrl.searchParams.get('callback_url');
    const echoedState = authorizeUrl.searchParams.get('state');
    expect(callbackUrl).toBe(`${ORIGIN}/api/providers/openrouter/oauth/callback`);
    expect(echoedState).toBe(start.state);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ key: 'sk-or-route-key-123456' }), { status: 200 }),
      ),
    );
    const missingState = await callbackGET(
      new Request(`${ORIGIN}/api/providers/openrouter/oauth/callback?code=or-route-code`),
      { params: Promise.resolve({ id: 'openrouter' }) },
    );
    expect(missingState.status).toBe(400);
    const res = await callbackGET(
      new Request(`${callbackUrl}?code=or-route-code&state=${echoedState}`),
      { params: Promise.resolve({ id: 'openrouter' }) },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Connected');
    expect(getStore().getProviderCredential('openrouter')).toEqual({
      kind: 'api-key',
      apiKey: 'sk-or-route-key-123456',
      label: 'OpenRouter OAuth',
    });
  });

  it('still completes the standard Anthropic state callback', async () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'route-client-id';
    const { state } = createAuthorizeStart('anthropic', ORIGIN, getStore());
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: 'anthropic-access-123456' }), {
            status: 200,
          }),
      ),
    );
    const res = await callbackGET(
      new Request(`${ORIGIN}/api/providers/anthropic/oauth/callback?code=abc&state=${state}`),
      { params: Promise.resolve({ id: 'anthropic' }) },
    );
    expect(res.status).toBe(200);
    expect(getStore().getProviderCredential('anthropic')).toMatchObject({
      kind: 'oauth',
      accessToken: 'anthropic-access-123456',
      accountLabel: 'OAuth account',
    });
  });
});

describe('ChatGPT loopback availability by origin', () => {
  it('rejects ChatGPT starts from remote origins at the start route', async () => {
    const res = await startPOST(
      postRequest(
        'https://forge.example.com/api/providers/chatgpt/oauth/start',
        undefined,
        'https://forge.example.com',
      ),
      { params: Promise.resolve({ id: 'chatgpt' }) },
    );
    expect(res.status).toBe(400);
  });

  it('hides ChatGPT OAuth for remote origins in config and providers, shows it for loopback', async () => {
    const remoteConfig = (await (
      await configGET(new Request('https://forge.example.com/api/config'))
    ).json()) as { providers: Array<{ id: string; oauthAvailable: boolean }> };
    const chatgptRemote = remoteConfig.providers.find((provider) => provider.id === 'chatgpt');
    const openrouterRemote = remoteConfig.providers.find(
      (provider) => provider.id === 'openrouter',
    );
    expect(chatgptRemote?.oauthAvailable).toBe(false);
    expect(openrouterRemote?.oauthAvailable).toBe(true);

    const localConfig = (await (
      await configGET(new Request('http://localhost:3000/api/config'))
    ).json()) as { providers: Array<{ id: string; oauthAvailable: boolean }> };
    expect(
      localConfig.providers.find((provider) => provider.id === 'chatgpt')?.oauthAvailable,
    ).toBe(true);

    const remoteProviders = (await (
      await providersGET(new Request('https://forge.example.com/api/providers'))
    ).json()) as { providers: Array<{ id: string; oauthAvailable: boolean }> };
    expect(
      remoteProviders.providers.find((provider) => provider.id === 'chatgpt')?.oauthAvailable,
    ).toBe(false);
    const localProviders = (await (
      await providersGET(new Request('http://127.0.0.1:3000/api/providers'))
    ).json()) as { providers: Array<{ id: string; oauthAvailable: boolean }> };
    expect(
      localProviders.providers.find((provider) => provider.id === 'chatgpt')?.oauthAvailable,
    ).toBe(true);
  });
});
