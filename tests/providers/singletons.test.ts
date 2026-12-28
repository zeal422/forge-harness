import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore, getStore, resetStoreForTests } from '@/lib/db';
import { resetCryptoCache, encryptJson, decryptJson } from '@/lib/providers/crypto';
import { summarizeCredentials } from '@/lib/providers/credentials';
import { testProviderConnection } from '@/lib/providers/credentials';
import { createAuthorizeStart, isOAuthConfigured } from '@/lib/providers/oauth';
import { getProviderPreset } from '@/lib/providers/registry';

const originalCwd = process.cwd();
let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-singleton-'));
  process.chdir(sandbox);
  process.env.HARNESS_DATA = path.join(sandbox, 'data');
});

afterEach(() => {
  resetStoreForTests();
  resetCryptoCache();
  delete process.env.HARNESS_DATA;
  delete process.env.FORGE_SECRET_KEY;
  delete process.env.OPENROUTER_API_KEY;
  process.chdir(originalCwd);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('store singleton', () => {
  it('reuses one instance until reset', () => {
    const first = getStore();
    const second = getStore();
    expect(second).toBe(first);
    resetStoreForTests();
    const third = getStore();
    expect(third).not.toBe(first);
    expect(third.listSessions()).toEqual([]);
  });
});

describe('crypto key sources', () => {
  it('uses FORGE_SECRET_KEY when provided', () => {
    process.env.FORGE_SECRET_KEY = 'operator-secret';
    const payload = { secret: 'value' };
    const encrypted = encryptJson(payload);
    expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
    // A file-based key would differ; force a re-read to prove env wins.
    resetCryptoCache();
    expect(decryptJson<typeof payload>(encrypted)).toEqual(payload);
  });

  it('refuses invalid secret files without overwriting them', () => {
    const keyFile = path.join(process.env.HARNESS_DATA!, '.secret');
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, 'not-hex');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() => encryptJson({ ok: true })).toThrow(/invalid key; refusing to overwrite/);
      expect(fs.readFileSync(keyFile, 'utf8')).toBe('not-hex');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('writes a 0600 secret file when no env key exists', () => {
    const keyFile = path.join(process.env.HARNESS_DATA!, '.secret');
    encryptJson({ probe: true });
    expect(fs.existsSync(keyFile)).toBe(true);
    const mode = fs.statSync(keyFile).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe('credential summaries edge cases', () => {
  it('reports oauth summaries with expiry and account labels', () => {
    const store = new HarnessStore(':memory:');
    store.setProviderCredential('anthropic', {
      kind: 'oauth',
      accessToken: 'access-token-987654',
      refreshToken: 'refresh-token-987654',
      expiresAt: Date.now() + 3_600_000,
      accountLabel: 'work account',
    });
    const summaries = summarizeCredentials(store);
    const anthropic = summaries.find((summary) => summary.providerId === 'anthropic')!;
    expect(anthropic.kind).toBe('oauth');
    expect(anthropic.preview).toBe('acce…7654');
    expect(anthropic.label).toBe('work account');
    expect(anthropic.expiresAt).not.toBeNull();
    expect(JSON.stringify(summaries)).not.toContain('access-token-987654');
    store.deleteProviderCredential('anthropic');
  });

  it('marks oauth providers without credentials as kind oauth', () => {
    const store = new HarnessStore(':memory:');
    const anthropic = summarizeCredentials(store).find(
      (summary) => summary.providerId === 'anthropic',
    )!;
    expect(anthropic.kind).toBe('oauth');
    expect(anthropic.source).toBe('none');
  });

  it('reads environment keys with labels', () => {
    process.env.OPENROUTER_API_KEY = 'or-env-123456';
    const store = new HarnessStore(':memory:');
    const openrouter = summarizeCredentials(store).find(
      (summary) => summary.providerId === 'openrouter',
    )!;
    expect(openrouter).toMatchObject({
      source: 'environment',
      kind: 'api-key',
      label: 'OPENROUTER_API_KEY',
      preview: 'or-e…3456',
    });
  });
});

describe('resolve and test edge branches', () => {
  it('tests connections against providers returning model lists', async () => {
    const store = new HarnessStore(':memory:');
    store.setProviderCredential('openai', { kind: 'api-key', apiKey: 'sk-openai-123456' });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: 'gpt-6.2-sol' }] }), { status: 200 }),
      ),
    );
    const result = await testProviderConnection(store, 'openai');
    expect(result.ok).toBe(true);
    expect(result.modelCount).toBe(1);
    store.deleteProviderCredential('openai');
  });

  it('treats bodies without model lists as reachable', async () => {
    const store = new HarnessStore(':memory:');
    store.setProviderCredential('openai', { kind: 'api-key', apiKey: 'sk-openai-123456' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    const result = await testProviderConnection(store, 'openai');
    expect(result.ok).toBe(true);
    expect(result.modelCount).toBeUndefined();
    store.deleteProviderCredential('openai');
  });
});

describe('oauth configuration helpers', () => {
  it('reports oauth availability based on the client id env var', () => {
    const anthropic = getProviderPreset('anthropic')!;
    expect(isOAuthConfigured(anthropic)).toBe(false);
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-123';
    expect(isOAuthConfigured(anthropic)).toBe(true);
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
    const deepseek = getProviderPreset('deepseek')!;
    expect(isOAuthConfigured(deepseek)).toBe(false);
  });

  it('builds authorize urls without client secrets when unset', () => {
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID = 'client-123';
    const { authorizeUrl } = createAuthorizeStart('anthropic', 'http://127.0.0.1:3000');
    expect(authorizeUrl).toContain('claude.ai/oauth/authorize');
    expect(authorizeUrl).toContain('client_id=client-123');
    delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
  });
});
