import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '@/lib/db/schema';
import { rebuildOAuthPendingV9 } from '@/lib/db/schema-migrations';

const openDbs: DatabaseSync[] = [];

function track(db: DatabaseSync): DatabaseSync {
  openDbs.push(db);
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) db.close();
});

function tables(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

/** Intercepts one exact statement so the migration fails after earlier writes landed. */
function throwOnExec(db: DatabaseSync, target: string, message: string) {
  const original = db.exec.bind(db);
  return vi.spyOn(db, 'exec').mockImplementation(((sql: string) => {
    if (sql.trim() === target) throw new Error(message);
    return original(sql);
  }) as never);
}

describe('rebuildOAuthPendingV9 rollback', () => {
  it('undoes the v9 rebuild when the DROP fails, then succeeds on retry', () => {
    const db = track(new DatabaseSync(':memory:'));
    db.exec(`
      CREATE TABLE oauth_pending (
        state TEXT PRIMARY KEY, provider_id TEXT NOT NULL,
        code_verifier TEXT NOT NULL, redirect_uri TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO oauth_pending VALUES ('s1', 'anthropic', 'ver', 'http://localhost:3000/cb', 123);
    `);
    const spy = throwOnExec(db, 'DROP TABLE oauth_pending', 'drop boom');
    try {
      expect(() => rebuildOAuthPendingV9(db)).toThrow(/drop boom/);
    } finally {
      spy.mockRestore();
    }
    expect(db.isTransaction).toBe(false);
    expect(tables(db)).toContain('oauth_pending');
    expect(tables(db)).not.toContain('oauth_pending_v9');
    expect(db.prepare('SELECT state, code_verifier FROM oauth_pending').all()).toEqual([
      { state: 's1', code_verifier: 'ver' },
    ]);
    // Retry on the same connection completes the rebuild.
    rebuildOAuthPendingV9(db);
    expect(db.prepare('SELECT state, flow_kind, app_origin FROM oauth_pending').all()).toEqual([
      { state: 's1', flow_kind: 'redirect', app_origin: null },
    ]);
  });
});

function minimalMigrateDb(extraSql: string): DatabaseSync {
  const db = track(new DatabaseSync(':memory:'));
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT, workspace_path TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
    CREATE TABLE snapshots (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
      files_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
    );
    ${extraSql}
  `);
  return db;
}

describe('permission_rules rebuild rollback', () => {
  it('undoes the rebuild when the DROP fails, then migrates on retry', () => {
    const db = minimalMigrateDb(`
      CREATE TABLE permission_rules (
        id TEXT PRIMARY KEY, tool TEXT NOT NULL, pattern TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'global',
        session_id TEXT, created_at TEXT NOT NULL
      );
      INSERT INTO permission_rules VALUES ('r1', 'bash', 'ls *', 'allow', 'project', NULL, '2026-01-01T00:00:00Z');
    `);
    const spy = throwOnExec(db, 'DROP TABLE permission_rules', 'drop boom');
    try {
      expect(() => migrate(db)).toThrow(/drop boom/);
    } finally {
      spy.mockRestore();
    }
    expect(db.isTransaction).toBe(false);
    expect(tables(db)).toContain('permission_rules');
    expect(tables(db)).not.toContain('permission_rules_new');
    expect(db.prepare('SELECT id, scope FROM permission_rules').all()).toEqual([
      { id: 'r1', scope: 'project' },
    ]);
    migrate(db);
    expect(db.prepare('SELECT id, scope, session_id FROM permission_rules').all()).toEqual([
      { id: 'r1', scope: 'global', session_id: null },
    ]);
  });
});

describe('scratch identity columns rollback', () => {
  it('undoes earlier ALTERs in the block when a later ALTER fails, then adds all on retry', () => {
    const db = minimalMigrateDb('');
    const spy = throwOnExec(
      db,
      'ALTER TABLE sessions ADD COLUMN scratch_workspace_ino TEXT',
      'scratch ino boom',
    );
    try {
      expect(() => migrate(db)).toThrow(/scratch ino boom/);
    } finally {
      spy.mockRestore();
    }
    expect(db.isTransaction).toBe(false);
    const columns = columnNames(db, 'sessions');
    // Earlier committed migration steps stand; the failed block is undone.
    expect(columns).toContain('workspace_kind');
    expect(columns).not.toContain('scratch_workspace_path');
    expect(columns).not.toContain('scratch_workspace_dev');
    expect(columns).not.toContain('scratch_workspace_ino');
    migrate(db);
    const after = columnNames(db, 'sessions');
    expect(after).toContain('scratch_workspace_path');
    expect(after).toContain('scratch_workspace_dev');
    expect(after).toContain('scratch_workspace_ino');
    expect(after).toContain('scratch_workspace_birth_ns');
  });
});
