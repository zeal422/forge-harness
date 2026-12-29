import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HarnessStore } from '@/lib/db';
import { SCHEMA_VERSION } from '@/lib/db/schema';

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-backup-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pre-migration database backup', () => {
  it('backs up an existing database once before applying the current schema', () => {
    const dbPath = path.join(dir, 'upgrade.db');
    // A pre-versioning database: real tables, user_version still 0.
    const old = new DatabaseSync(dbPath);
    old.exec(
      "CREATE TABLE legacy_marker (value TEXT); INSERT INTO legacy_marker VALUES ('keep-me');",
    );
    old.close();

    const upgrading = new HarnessStore(dbPath);
    upgrading.close();

    const backupDir = path.join(dir, 'backups');
    // Opening a WAL-mode backup materializes -wal/-shm sidecars next to it;
    // only the .db files are the backups themselves.
    const backupFiles = () => fs.readdirSync(backupDir).filter((name) => name.endsWith('.db'));
    expect(backupFiles()).toHaveLength(1);
    const backupPath = path.join(backupDir, backupFiles()[0]!);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    const row = backup.prepare('SELECT value FROM legacy_marker').get() as { value: string };
    expect(row.value).toBe('keep-me');
    backup.close();

    // The migrated database now carries the current version, so a second open
    // must not pile up another backup.
    const reopened = new HarnessStore(dbPath);
    expect(reopened.schemaApplied()).toBe(SCHEMA_VERSION);
    reopened.close();
    expect(backupFiles()).toHaveLength(1);
  });

  it('backs up a version 1 database once before adding run_owner', () => {
    const v1Dir = path.join(dir, 'v1');
    const dbPath = path.join(v1Dir, 'harness.db');
    fs.mkdirSync(v1Dir, { recursive: true });
    // The 0.1.0 sessions shape: every column except run_owner, stamped 1.
    const old = new DatabaseSync(dbPath);
    // Legacy fixture: historical column defaults are the migration input.
    old.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      model TEXT NOT NULL DEFAULT 'glm-4-plus',
      provider_id TEXT NOT NULL DEFAULT 'zai',
      permission_mode TEXT NOT NULL DEFAULT 'default',
      system_prompt TEXT,
      todos_json TEXT NOT NULL DEFAULT '[]',
      stats_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO sessions (id, title, status, created_at, updated_at)
      VALUES ('v1-session', 'keep-me', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 1;`);
    old.close();

    const before = new DatabaseSync(dbPath, { readOnly: true });
    expect(before.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    before.close();

    const upgraded = new HarnessStore(dbPath);
    expect(upgraded.getSession('v1-session')!.title).toBe('keep-me');
    upgraded.close();

    const backupDir = path.join(v1Dir, 'backups');
    const backupFiles = () => fs.readdirSync(backupDir).filter((name) => name.endsWith('.db'));
    expect(backupFiles()).toHaveLength(1);
    const backup = new DatabaseSync(path.join(backupDir, backupFiles()[0]!), {
      readOnly: true,
    });
    const backupColumns = backup.prepare('PRAGMA table_info(sessions)').all() as Array<{
      name: string;
    }>;
    expect(backupColumns.map((column) => column.name)).not.toContain('run_owner');
    const backupRow = backup
      .prepare('SELECT title FROM sessions WHERE id = ?')
      .get('v1-session') as { title: string };
    expect(backupRow.title).toBe('keep-me');
    backup.close();

    const reopened = new HarnessStore(dbPath);
    expect(reopened.schemaApplied()).toBe(SCHEMA_VERSION);
    reopened.close();
    expect(backupFiles()).toHaveLength(1);

    const migrated = new DatabaseSync(dbPath, { readOnly: true });
    const migratedTableInfo = migrated.prepare('PRAGMA table_info(sessions)').all() as Array<{
      name: string;
    }>;
    expect(migratedTableInfo.map((column) => column.name)).toContain('run_owner');
    migrated.close();
  });

  it('backs up a version 1 database that already has the run_owner column', () => {
    const v1Dir = path.join(dir, 'v1-owned');
    const dbPath = path.join(v1Dir, 'harness.db');
    fs.mkdirSync(v1Dir, { recursive: true });
    // The 0.1.5 shape: run_owner present, but still stamped version 1.
    const current = new DatabaseSync(dbPath);
    // Legacy fixture: historical column defaults are the migration input.
    current.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      model TEXT NOT NULL DEFAULT 'glm-4-plus',
      provider_id TEXT NOT NULL DEFAULT 'zai',
      permission_mode TEXT NOT NULL DEFAULT 'default',
      system_prompt TEXT,
      todos_json TEXT NOT NULL DEFAULT '[]',
      stats_json TEXT NOT NULL DEFAULT '{}',
      run_owner TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO sessions (id, title, status, created_at, updated_at)
      VALUES ('v1-owned-session', 'keep-me-too', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 1;`);
    current.close();

    const upgraded = new HarnessStore(dbPath);
    expect(upgraded.schemaApplied()).toBe(SCHEMA_VERSION);
    upgraded.close();

    const backupFiles = fs
      .readdirSync(path.join(v1Dir, 'backups'))
      .filter((name) => name.endsWith('.db'));
    expect(backupFiles).toHaveLength(1);
    const backup = new DatabaseSync(path.join(v1Dir, 'backups', backupFiles[0]!), {
      readOnly: true,
    });
    const backupColumns = backup.prepare('PRAGMA table_info(sessions)').all() as Array<{
      name: string;
    }>;
    expect(backupColumns.map((column) => column.name)).toContain('run_owner');
    backup.close();

    const reopened = new HarnessStore(dbPath);
    reopened.close();
    expect(
      fs.readdirSync(path.join(v1Dir, 'backups')).filter((n) => n.endsWith('.db')),
    ).toHaveLength(1);
  });

  it('does not back up a fresh database with nothing to preserve', () => {
    const freshDir = path.join(dir, 'fresh');
    const store = new HarnessStore(path.join(freshDir, 'harness.db'));
    store.close();
    expect(fs.existsSync(path.join(freshDir, 'backups'))).toBe(false);
  });

  it('rebuilds a version-2 permission_rules table with the session foreign key', () => {
    const v2Dir = path.join(dir, 'v2rules');
    fs.mkdirSync(v2Dir, { recursive: true });
    const dbPath = path.join(v2Dir, 'harness.db');
    const old = new DatabaseSync(dbPath);
    // Legacy fixture: historical column defaults are the migration input.
    old.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      model TEXT NOT NULL DEFAULT 'glm-4-plus',
      provider_id TEXT NOT NULL DEFAULT 'zai',
      permission_mode TEXT NOT NULL DEFAULT 'default',
      system_prompt TEXT,
      todos_json TEXT NOT NULL DEFAULT '[]',
      stats_json TEXT NOT NULL DEFAULT '{}',
      run_owner TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO sessions (id, title, status, created_at, updated_at)
      VALUES ('keep-session', 'keep', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    CREATE TABLE permission_rules (
      id TEXT PRIMARY KEY,
      tool TEXT NOT NULL,
      pattern TEXT NOT NULL DEFAULT '',
      effect TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'project',
      session_id TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO permission_rules VALUES
      ('r-project-stale', 'bash', 'proj-stale*', 'allow', 'project', 'ghost-session', '2026-01-01T00:00:00.000Z'),
      ('r-project-null', 'bash', 'proj-null*', 'allow', 'project', NULL, '2026-01-01T00:00:00.000Z'),
      ('r-session-valid', 'bash', 'sess-valid*', 'allow', 'session', 'keep-session', '2026-01-01T00:00:00.000Z'),
      ('r-session-orphan', 'bash', 'sess-orphan*', 'allow', 'session', 'ghost-session', '2026-01-01T00:00:00.000Z'),
      ('r-session-null', 'bash', 'sess-null*', 'allow', 'session', NULL, '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 2;`);
    old.close();

    const upgraded = new HarnessStore(dbPath);
    try {
      // Project rules survive with session_id normalized to NULL; the
      // valid session rule keeps its reference; orphans are dropped.
      const rules = upgraded.listPermissionRules('keep-session');
      expect(rules.map((rule) => rule.pattern).sort()).toEqual([
        'proj-null*',
        'proj-stale*',
        'sess-valid*',
      ]);
      expect(rules.find((rule) => rule.pattern === 'proj-stale*')!.sessionId).toBeNull();
      // The rebuilt table enforces the foreign key like a fresh schema.
      expect(() =>
        upgraded.addPermissionRule({
          tool: 'bash',
          pattern: 'nope*',
          effect: 'allow',
          scope: 'session',
          sessionId: 'ghost-session',
        }),
      ).toThrow(/FOREIGN KEY/);
      // Cascade now applies on the upgraded database too.
      upgraded.deleteSession('keep-session');
      expect(
        upgraded
          .listPermissionRules()
          .map((rule) => rule.pattern)
          .sort(),
      ).toEqual(['proj-null*', 'proj-stale*']);
    } finally {
      upgraded.close();
    }
  });

  it('backs up a version 7 database before the schema v8 repair', () => {
    const v7Dir = path.join(dir, 'v7');
    const dbPath = path.join(v7Dir, 'harness.db');
    fs.mkdirSync(v7Dir, { recursive: true });
    const fresh = new HarnessStore(dbPath);
    fresh.close();
    const downgrade = new DatabaseSync(dbPath);
    downgrade.exec('PRAGMA user_version = 7;');
    downgrade.close();

    const upgraded = new HarnessStore(dbPath);
    expect(upgraded.schemaApplied()).toBe(SCHEMA_VERSION);
    upgraded.close();

    const backupFiles = fs
      .readdirSync(path.join(v7Dir, 'backups'))
      .filter((name) => name.endsWith('.db'));
    expect(backupFiles).toHaveLength(1);
    const backup = new DatabaseSync(path.join(v7Dir, 'backups', backupFiles[0]!), {
      readOnly: true,
    });
    expect(backup.prepare('PRAGMA user_version').get()).toEqual({ user_version: 7 });
    backup.close();
  });
});

describe('busy WAL checkpoint guard', () => {
  it('refuses the pre-migration backup while another connection holds the WAL', async () => {
    const { backupBeforeMigration } = await import('@/lib/db/schema-migrations');
    const dbPath = path.join(dir, 'busy.db');
    const holder = new DatabaseSync(dbPath);
    holder.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE t (value TEXT); INSERT INTO t VALUES ('one');",
    );
    const contender = new DatabaseSync(dbPath);
    holder.exec('BEGIN IMMEDIATE');
    holder.prepare('INSERT INTO t VALUES (?)').run('two');
    try {
      expect(() => backupBeforeMigration(contender, dbPath)).toThrow(
        /Could not checkpoint the database WAL before the pre-migration backup/,
      );
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
      contender.close();
    }
    // With the writer gone the same call proceeds and copies the file.
    const reopened = new DatabaseSync(dbPath);
    try {
      backupBeforeMigration(reopened, dbPath);
      const backupFiles = fs
        .readdirSync(path.join(dir, 'backups'))
        .filter((name) => name.endsWith('.db'));
      expect(backupFiles.length).toBeGreaterThanOrEqual(1);
    } finally {
      reopened.close();
    }
  });
});

describe('checkpoint result without a busy field', () => {
  it('proceeds with the backup copy when the checkpoint row omits busy', async () => {
    const { backupBeforeMigration } = await import('@/lib/db/schema-migrations');
    const dbPath = path.join(dir, 'nobusy.db');
    fs.writeFileSync(dbPath, 'fake-db-bytes');
    const fakeDb = {
      prepare(sql: string) {
        return {
          get() {
            if (sql.includes('user_version')) return { user_version: 0 };
            if (sql.includes('sqlite_master')) return { n: 3 };
            return { log: 0, checkpointed: 0 };
          },
        };
      },
    };
    backupBeforeMigration(fakeDb as never, dbPath);
    const backups = fs
      .readdirSync(path.join(dir, 'backups'))
      .filter((name) => name.endsWith('.db'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
    const contents = backups.map((name) =>
      fs.readFileSync(path.join(dir, 'backups', name), 'utf8'),
    );
    expect(contents).toContain('fake-db-bytes');
  });
});
