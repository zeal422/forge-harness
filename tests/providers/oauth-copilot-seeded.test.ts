import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessStore } from '@/lib/db';
import { pollCopilotDeviceFlow, startOAuthFlow } from '@/lib/providers/oauth';
import { COPILOT_TOKEN_EXCHANGE_URL } from '@/lib/providers/oauth-copilot';

const ORIGIN = 'http://localhost:3000';
let store: HarnessStore;

beforeEach(() => {
  store = new HarnessStore(':memory:');
});

afterEach(() => {
  store.close();
  vi.unstubAllGlobals();
});

describe('Copilot seeded device flows', () => {
  function stubTokenAndExchange(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const target = String(url);
        if (target.includes('github.com/login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'gh-token-123' }));
        }
        if (target === COPILOT_TOKEN_EXCHANGE_URL) {
          return new Response(
            JSON.stringify({ token: 'copilot-token-seeded', expires_at: 1893456000 }),
          );
        }
        throw new Error(`unexpected fetch ${target}`);
      }),
    );
  }

  function seedDeviceFlow(state: string, appOrigin: string | null): void {
    store.setPendingOAuthFlow({
      state,
      providerId: 'github-copilot',
      codeVerifier: null,
      redirectUri: null,
      createdAt: Date.now(),
      flowKind: 'device',
      appOrigin,
      deviceCode: 'device-code-seeded',
      intervalMs: 5000,
      expiresAt: Date.now() + 900_000,
    });
  }

  it('adopts a seeded device flow whose row carries no app origin', async () => {
    stubTokenAndExchange();
    seedDeviceFlow('seeded-device-state', null);
    const result = await pollCopilotDeviceFlow('github-copilot', 'seeded-device-state', store);
    expect(result.status).toBe('connected');
  });

  it('rejects a seeded poll superseded by a newer login attempt', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const target = String(url);
        if (target.includes('github.com/login/device/code')) {
          return new Response(
            JSON.stringify({
              device_code: 'device-code-new',
              user_code: '9999-ZZZZ',
              verification_uri: 'https://github.com/login/device',
              expires_in: 900,
              interval: 5,
            }),
            { status: 200 },
          );
        }
        if (target.includes('github.com/login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'gh-token-123' }));
        }
        if (target === COPILOT_TOKEN_EXCHANGE_URL) {
          return new Response(
            JSON.stringify({ token: 'copilot-token-new', expires_at: 1893456000 }),
          );
        }
        throw new Error(`unexpected fetch ${target}`);
      }),
    );
    seedDeviceFlow('stale-device-state', ORIGIN);
    const start = await startOAuthFlow('github-copilot', ORIGIN, store);
    expect(start.kind).toBe('device');
    await expect(
      pollCopilotDeviceFlow('github-copilot', 'stale-device-state', store),
    ).rejects.toThrow(/Unknown or expired OAuth flow/);
  });
});

describe('Copilot non-JSON token response', () => {
  it('fails the poll when the GitHub token endpoint returns HTML', async () => {
    store.setPendingOAuthFlow({
      state: 'html-device-state',
      providerId: 'github-copilot',
      codeVerifier: null,
      redirectUri: null,
      createdAt: Date.now(),
      flowKind: 'device',
      appOrigin: ORIGIN,
      deviceCode: 'device-code-html',
      intervalMs: 5000,
      expiresAt: Date.now() + 900_000,
    });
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
      pollCopilotDeviceFlow('github-copilot', 'html-device-state', store),
    ).rejects.toThrow(/HTTP 502/);
    expect(store.getProviderCredential('github-copilot')).toBeNull();
  });
});
