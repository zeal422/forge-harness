import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { SCHEMA_VERSION } from '@/lib/db/schema';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-schema-v9-'));
  dbPath = path.join(dir, 'harness.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function pendingColumns(pathToDb: string): string[] {
  const db = new DatabaseSync(pathToDb, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA table_info(oauth_pending)').all() as unknown as Array<{
      name: string;
    }>;
    return rows.map((row) => row.name);
  } finally {
    db.close();
  }
}

function pendingStates(dbFile: string): string[] {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const rows = db
      .prepare('SELECT state FROM oauth_pending ORDER BY state')
      .all() as unknown as Array<{
      state: string;
    }>;
    return rows.map((row) => row.state);
  } finally {
    db.close();
  }
}

describe('schema v9 oauth_pending', () => {
  it('creates the v9 shape on a fresh database', () => {
    const store = new HarnessStore(dbPath);
    expect(store.schemaApplied()).toBe(9);
    expect(SCHEMA_VERSION).toBe(9);
    store.close();
    expect(pendingColumns(dbPath)).toEqual(
      expect.arrayContaining([
        'state',
        'provider_id',
        'code_verifier',
        'redirect_uri',
        'created_at',
        'flow_kind',
        'app_origin',
        'device_code',
        'interval_ms',
        'expires_at',
      ]),
    );
  });

  it('migrates v8 rows as redirect flows with null expiry', () => {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE oauth_pending (
        state TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`);
    legacy.exec('PRAGMA user_version = 8');
    const createdAt = Date.now();
    legacy
      .prepare('INSERT INTO oauth_pending VALUES (?, ?, ?, ?, ?)')
      .run('legacy-state', 'anthropic', 'verifier-123', 'http://localhost:3000/cb', createdAt);
    legacy.close();

    const store = new HarnessStore(dbPath);
    try {
      expect(store.schemaApplied()).toBe(9);
      const row = store.getPendingOAuthFlow('legacy-state');
      expect(row).toMatchObject({
        state: 'legacy-state',
        providerId: 'anthropic',
        codeVerifier: 'verifier-123',
        redirectUri: 'http://localhost:3000/cb',
        createdAt,
        flowKind: 'redirect',
        appOrigin: null,
        deviceCode: null,
        intervalMs: null,
        expiresAt: null,
      });
      const deviceExpiresAt = Date.now() + 900_000;
      store.setPendingOAuthFlow({
        state: 'device-after-migration',
        providerId: 'github-copilot',
        codeVerifier: null,
        redirectUri: null,
        createdAt: Date.now(),
        flowKind: 'device',
        appOrigin: 'http://localhost:3000',
        deviceCode: 'device-code-xyz',
        intervalMs: 5000,
        expiresAt: deviceExpiresAt,
      });
      const deviceRow = store.getPendingOAuthFlow('device-after-migration');
      expect(deviceRow).toMatchObject({
        state: 'device-after-migration',
        providerId: 'github-copilot',
        codeVerifier: null,
        redirectUri: null,
        flowKind: 'device',
        deviceCode: 'device-code-xyz',
        intervalMs: 5000,
        expiresAt: deviceExpiresAt,
      });
    } finally {
      store.close();
    }
    expect(pendingColumns(dbPath)).toContain('flow_kind');
  });

  it('treats legacy null-expiry rows past the TTL as expired at lookup', () => {
    const store = new HarnessStore(dbPath);
    try {
      store.setPendingOAuthFlow({
        state: 'old-legacy',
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
      expect(store.getPendingOAuthFlow('old-legacy')).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe('oauth flow sweeping', () => {
  it('sweeps expired OAuth flows on the periodic timer', () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sweep-'));
    const sweepDb = path.join(dir, 'sweep.db');
    const sweepStore = new HarnessStore(sweepDb);
    try {
      sweepStore.setPendingOAuthFlow({
        state: 'stale-state',
        providerId: 'anthropic',
        codeVerifier: 'verifier',
        redirectUri: 'http://localhost/cb',
        createdAt: Date.now() - 11 * 60 * 1000,
        flowKind: 'redirect',
        appOrigin: null,
        deviceCode: null,
        intervalMs: null,
        expiresAt: null,
      });
      // Physical presence before the sweep, read without the expiry-aware
      // lookup that would delete the row on contact and mask a dead sweep.
      expect(pendingStates(sweepDb)).toContain('stale-state');
      // One sweep interval later the row is physically gone from the table.
      vi.advanceTimersByTime(5 * 60 * 1000);
      expect(pendingStates(sweepDb)).not.toContain('stale-state');
    } finally {
      sweepStore.close();
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes expired oauth flows during stale cleanup', () => {
    const flowStore = new HarnessStore(dbPath);
    try {
      flowStore.setPendingOAuthFlow({
        state: 'fresh',
        providerId: 'anthropic',
        codeVerifier: 'verifier',
        redirectUri: 'http://localhost:3000/api/providers/anthropic/oauth/callback',
        createdAt: Date.now(),
        flowKind: 'redirect',
        appOrigin: null,
        deviceCode: null,
        intervalMs: null,
        expiresAt: null,
      });
      flowStore.setPendingOAuthFlow({
        state: 'stale',
        providerId: 'anthropic',
        codeVerifier: 'verifier',
        redirectUri: 'http://localhost:3000/api/providers/anthropic/oauth/callback',
        createdAt: Date.now() - 11 * 60 * 1000,
        flowKind: 'redirect',
        appOrigin: null,
        deviceCode: null,
        intervalMs: null,
        expiresAt: null,
      });
      expect(pendingStates(dbPath)).toEqual(['fresh', 'stale']);
      flowStore.cleanupStale();
      expect(pendingStates(dbPath)).toEqual(['fresh']);
    } finally {
      flowStore.close();
    }
  });
});

describe('pending flow lookup by provider and origin', () => {
  it('skips and deletes expired rows, returning the fresh one', () => {
    const store = new HarnessStore(dbPath);
    try {
      const base = {
        providerId: 'openrouter',
        codeVerifier: 'verifier',
        redirectUri: 'http://localhost:3000/cb',
        flowKind: 'redirect' as const,
        appOrigin: 'http://localhost:3000',
        deviceCode: null,
        intervalMs: null,
      };
      store.setPendingOAuthFlow({
        ...base,
        state: 'fresh-row',
        createdAt: Date.now() - 1000,
        expiresAt: Date.now() + 600_000,
      });
      store.setPendingOAuthFlow({
        ...base,
        state: 'expired-row',
        createdAt: Date.now(),
        expiresAt: Date.now() - 1,
      });
      expect(pendingStates(dbPath)).toEqual(['expired-row', 'fresh-row']);
      const found = store.getPendingOAuthFlowByProviderOrigin(
        'openrouter',
        'http://localhost:3000',
      );
      expect(found?.state).toBe('fresh-row');
      expect(pendingStates(dbPath)).toEqual(['fresh-row']);
      expect(
        store.getPendingOAuthFlowByProviderOrigin('openrouter', 'http://other.example'),
      ).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe('pending flow prune with absolute expiry', () => {
  it('keeps a 15-minute device flow past the legacy TTL until its expiry', () => {
    vi.useFakeTimers();
    const pruneStore = new HarnessStore(dbPath);
    try {
      // Seeded already a minute old, so at the +10m sweep the row is past
      // the legacy TTL cutoff but a full 4 minutes short of its expiry:
      // the old unconditional created_at cutoff would delete it here.
      const createdAt = Date.now() - 60_000;
      pruneStore.setPendingOAuthFlow({
        state: 'device-15m',
        providerId: 'github-copilot',
        codeVerifier: null,
        redirectUri: null,
        createdAt,
        flowKind: 'device',
        appOrigin: 'http://localhost:3000',
        deviceCode: 'device-code-123',
        intervalMs: 5000,
        expiresAt: createdAt + 15 * 60 * 1000,
      });
      vi.advanceTimersByTime(10 * 60 * 1000);
      pruneStore.prunePendingOAuthFlows(10 * 60 * 1000);
      expect(pendingStates(dbPath)).toContain('device-15m');
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      pruneStore.prunePendingOAuthFlows(10 * 60 * 1000);
      expect(pendingStates(dbPath)).not.toContain('device-15m');
    } finally {
      pruneStore.close();
      vi.useRealTimers();
    }
  });
});

describe('consumePendingOAuthFlow', () => {
  it('returns the row once and null on a second redemption', () => {
    const store = new HarnessStore(dbPath);
    try {
      store.setPendingOAuthFlow({
        state: 'consume-me',
        providerId: 'anthropic',
        codeVerifier: 'verifier',
        redirectUri: 'http://localhost:3000/cb',
        createdAt: Date.now(),
        flowKind: 'redirect',
        appOrigin: 'http://localhost:3000',
        deviceCode: null,
        intervalMs: null,
        expiresAt: Date.now() + 600_000,
      });
      const first = store.consumePendingOAuthFlow('consume-me');
      expect(first).toMatchObject({
        state: 'consume-me',
        providerId: 'anthropic',
        codeVerifier: 'verifier',
      });
      expect(store.consumePendingOAuthFlow('consume-me')).toBeNull();
      expect(pendingStates(dbPath)).not.toContain('consume-me');
    } finally {
      store.close();
    }
  });

  it('deletes expired rows and returns null', () => {
    const store = new HarnessStore(dbPath);
    try {
      store.setPendingOAuthFlow({
        state: 'consume-expired',
        providerId: 'anthropic',
        codeVerifier: 'verifier',
        redirectUri: 'http://localhost:3000/cb',
        createdAt: Date.now() - 60_000,
        flowKind: 'redirect',
        appOrigin: 'http://localhost:3000',
        deviceCode: null,
        intervalMs: null,
        expiresAt: Date.now() - 1,
      });
      expect(pendingStates(dbPath)).toContain('consume-expired');
      expect(store.consumePendingOAuthFlow('consume-expired')).toBeNull();
      expect(pendingStates(dbPath)).not.toContain('consume-expired');
    } finally {
      store.close();
    }
  });
});
