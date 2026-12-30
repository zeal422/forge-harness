import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/config/route';
import { getStore } from '@/lib/db';
import { listProviderPresets } from '@/lib/providers/registry';
import packageJson from '@/package.json';

const KEYS = ['VERCEL', 'VERCEL_ENV', 'npm_package_version'] as const;
let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> = [];

function setEnv(overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>): void {
  if (saved.length === 0) {
    saved = KEYS.map((key) => ({ key, value: process.env[key], present: key in process.env }));
  }
  for (const key of KEYS) {
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
}

afterEach(() => {
  for (const { key, value, present } of saved) {
    if (present) process.env[key] = value;
    else delete process.env[key];
  }
  saved = [];
});

describe('GET /api/config deployment limits', () => {
  it('exposes the effective limits under the predicate', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await GET();
    const body = (await res.json()) as {
      messageBodyLimitBytes?: number;
      importBodyLimitBytes?: number;
    };
    expect(body.messageBodyLimitBytes).toBe(4_000_000);
    expect(body.importBodyLimitBytes).toBe(4_000_000);
  });

  it('offers only auto permission mode under the predicate', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await GET();
    const body = (await res.json()) as { permissionModes?: string[] };
    expect(body.permissionModes).toEqual(['auto']);
  });

  it('exposes the local limits without the predicate', async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await GET();
    const body = (await res.json()) as {
      messageBodyLimitBytes?: number;
      importBodyLimitBytes?: number;
      permissionModes?: string[];
    };
    expect(body.permissionModes).toEqual(['auto', 'default', 'plan']);
    expect(body.messageBodyLimitBytes).toBe(12_000_000);
    expect(body.importBodyLimitBytes).toBe(32 * 1024 * 1024);
  });

  it('reports the package version when npm_package_version is unset', async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined, npm_package_version: undefined });
    const res = await GET();
    const body = (await res.json()) as { version?: string };
    expect(body.version).toBe(packageJson.version);
  });

  it('prefers npm_package_version when it is set', async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined, npm_package_version: '9.9.9-test' });
    const res = await GET();
    const body = (await res.json()) as { version?: string };
    expect(body.version).toBe('9.9.9-test');
  });
});

describe('GET /api/config configured flags', () => {
  interface ConfigBody {
    providers: Array<{ id: string; configured: boolean; requiresAuth: boolean }>;
    defaultProvider: string;
    llmConfigured: boolean;
  }

  function byId(body: ConfigBody, id: string) {
    return body.providers.find((provider) => provider.id === id);
  }

  function clearProviderEnvs(): void {
    // Every preset env key and stored credential, so a key present in the
    // developer shell cannot leak a configured flag into these assertions.
    for (const preset of listProviderPresets()) {
      for (const key of preset.envKeys) vi.stubEnv(key, '');
      getStore().deleteProviderCredential(preset.id);
    }
    vi.stubEnv('FORGE_DEFAULT_PROVIDER', '');
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    getStore().deleteProviderCredential('anthropic');
    getStore().deleteProviderCredential('nvidia');
  });

  it('marks env-key and stored credentials configured, others not', async () => {
    clearProviderEnvs();
    vi.stubEnv('NVIDIA_API_KEY', 'nvapi-testkey123');
    getStore().setProviderCredential('anthropic', { kind: 'api-key', apiKey: 'sk-test-123456' });
    const body = (await (await GET()).json()) as ConfigBody;
    expect(body.providers).toHaveLength(30);
    expect(byId(body, 'nvidia')?.configured).toBe(true);
    expect(byId(body, 'anthropic')?.configured).toBe(true);
    expect(byId(body, 'openai')?.configured).toBe(false);
    // Credential-free locals carry no credential flag; selection keeps them via requiresAuth.
    expect(byId(body, 'ollama')).toMatchObject({ configured: false, requiresAuth: false });
    expect(body.llmConfigured).toBe(true);
  });

  it('treats a whitespace-only env key as unconfigured', async () => {
    clearProviderEnvs();
    vi.stubEnv('NVIDIA_API_KEY', '   ');
    const body = (await (await GET()).json()) as ConfigBody;
    expect(byId(body, 'nvidia')?.configured).toBe(false);
    expect(body.llmConfigured).toBe(false);
  });

  it('keeps the effective-defaults fallback over the same configured ids', async () => {
    clearProviderEnvs();
    getStore().setProviderCredential('anthropic', { kind: 'api-key', apiKey: 'sk-test-123456' });
    const body = (await (await GET()).json()) as ConfigBody;
    expect(body.defaultProvider).toBe('anthropic');

    clearProviderEnvs();
    const bare = (await (await GET()).json()) as ConfigBody;
    expect(bare.defaultProvider).toBe('openai');
    expect(bare.llmConfigured).toBe(false);
  });
});
