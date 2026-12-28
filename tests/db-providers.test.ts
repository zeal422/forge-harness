import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HarnessStore, resolveDataDir, resolveDbPath } from '@/lib/db';

let dir: string;
let originalCwd: string;

beforeAll(() => {
  originalCwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-store-'));
  process.chdir(dir);
});

afterAll(() => {
  // Restore before deleting: coverage and other relative-path writers
  // must not flush into a removed working directory.
  process.chdir(originalCwd);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('provider credentials storage', () => {
  it('stores, lists and deletes encrypted credentials', () => {
    const store = new HarnessStore(path.join(dir, 'creds.db'));
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-deep-secret-123' });
    store.setProviderCredential('anthropic', {
      kind: 'oauth',
      accessToken: 'access-token-123',
      refreshToken: 'refresh-token-123',
      expiresAt: Date.now() + 1000,
      accountLabel: 'work',
    });

    expect(store.getProviderCredential('deepseek')).toEqual({
      kind: 'api-key',
      apiKey: 'sk-deep-secret-123',
      label: undefined,
    });
    const list = store.listProviderCredentials();
    expect(list.map((row) => row.providerId)).toEqual(['anthropic', 'deepseek']);
    expect(JSON.stringify(list)).not.toContain('sk-deep-secret-123');

    const raw = fs.readFileSync(path.join(dir, 'creds.db'));
    expect(raw.includes('sk-deep-secret-123')).toBe(false);

    expect(store.deleteProviderCredential('deepseek')).toBe(true);
    expect(store.getProviderCredential('deepseek')).toBeNull();
    store.close();
  });

  it('returns null instead of throwing for corrupt payloads', () => {
    const store = new HarnessStore(path.join(dir, 'corrupt.db'));
    const raw = new DatabaseSync(path.join(dir, 'corrupt.db'));
    raw
      .prepare(
        "INSERT INTO provider_credentials (provider_id, kind, payload, created_at, updated_at) VALUES ('x','api-key','garbage','2026-01-01','2026-01-01')",
      )
      .run();
    raw.close();
    expect(store.getProviderCredential('x')).toBeNull();
    store.close();
  });
});

describe('session provider column', () => {
  it('defaults to the first catalog preset and can be updated', () => {
    const store = new HarnessStore(path.join(dir, 'providers.db'));
    const session = store.createSession();
    expect(session.providerId).toBe('openai');
    expect(session.model).toBe('gpt-6.2-sol');
    store.updateSession(session.id, { providerId: 'deepseek', model: 'deepseek-flash' });
    expect(store.getSession(session.id)).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-flash',
    });
    store.close();
  });

  it('migrates databases created before the provider column existed', () => {
    const dbPath = path.join(dir, 'legacy.db');
    const legacy = new DatabaseSync(dbPath);
    // Legacy fixture: historical column defaults are the migration input.
    legacy.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        model TEXT NOT NULL DEFAULT 'glm-4-plus',
        permission_mode TEXT NOT NULL DEFAULT 'default',
        system_prompt TEXT,
        todos_json TEXT NOT NULL DEFAULT '[]',
        stats_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    // A pre-provider-era row (no provider_id supplied) migrates to Z.AI;
    // sessions created after the migration still take the current defaults.
    legacy
      .prepare(
        "INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('legacy-1', 'Legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    legacy.close();
    const store = new HarnessStore(dbPath);
    expect(store.getSession('legacy-1')).toMatchObject({
      providerId: 'zai',
      model: 'glm-4-plus',
    });
    const fresh = store.createSession();
    expect(fresh).toMatchObject({ providerId: 'openai', model: 'gpt-6.2-sol' });
    const session = store.createSession({ providerId: 'groq' });
    expect(session.providerId).toBe('groq');
    store.close();
  });
});

describe('path resolution helpers', () => {
  it('resolves the data dir and db path from the environment', () => {
    const previous = process.env.HARNESS_DATA;
    try {
      process.env.HARNESS_DATA = '/tmp/forge-custom-data';
      expect(resolveDataDir()).toBe('/tmp/forge-custom-data');
      expect(resolveDbPath()).toBe('/tmp/forge-custom-data/harness.db');
      delete process.env.HARNESS_DATA;
      expect(resolveDataDir()).toBe(path.join(process.cwd(), 'data'));
      expect(resolveDbPath()).toBe(path.join(process.cwd(), 'data', 'harness.db'));
    } finally {
      if (previous !== undefined) process.env.HARNESS_DATA = previous;
      else delete process.env.HARNESS_DATA;
    }
  });
});

describe('stale credential cleanup is idempotent', () => {
  afterEach(() => {
    fs.rmSync(path.join(dir, 'stale.db'), { force: true });
    fs.rmSync(`${path.join(dir, 'stale.db')}-wal`, { force: true });
    fs.rmSync(`${path.join(dir, 'stale.db')}-shm`, { force: true });
  });

  it('keeps credentials untouched when marking stale runs', () => {
    const dbPath = path.join(dir, 'stale.db');
    const store = new HarnessStore(dbPath);
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-keep-me-123456' });
    const session = store.createSession();
    store.updateSession(session.id, { status: 'running' });
    const message = store.appendMessage(session.id, 'assistant', '');
    store.addToolCall({ sessionId: session.id, messageId: message.id, tool: 'bash', args: {} });

    store.cleanupStale();
    expect(store.getProviderCredential('deepseek')?.kind).toBe('api-key');
    expect(store.getSession(session.id)!.status).toBe('error');
    store.close();
  });
});
