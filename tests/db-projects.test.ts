import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HarnessStore } from '@/lib/db';
import { SCHEMA_VERSION, migrate } from '@/lib/db/schema';

let store: HarnessStore;
let dir: string;
let folderA: string;
let folderB: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-projects-db-'));
  store = new HarnessStore(path.join(dir, 'test.db'));
  folderA = path.join(dir, 'alpha');
  folderB = path.join(dir, 'beta');
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('projects repository', () => {
  it('creates projects, dedupes by lookup, and orders pinned first', () => {
    const beta = store.createProject({ name: 'Beta', path: folderB });
    const alpha = store.createProject({ name: 'Alpha', path: folderA });
    expect(store.getProjectByPath(folderA)?.id).toBe(alpha.id);
    expect(beta.sessionCount).toBe(0);
    store.updateProject(alpha.id, { pinned: true });
    expect(store.listProjects().map((project) => project.id)).toEqual([alpha.id, beta.id]);
    expect(() => store.createProject({ name: 'Again', path: folderA })).toThrow(/UNIQUE/);
  });

  it('excludes archived projects unless asked', () => {
    const alpha = store.createProject({ name: 'Alpha', path: folderA });
    store.createProject({ name: 'Beta', path: folderB });
    store.updateProject(alpha.id, { archived: true });
    expect(store.listProjects().map((project) => project.name)).toEqual(['Beta']);
    expect(store.listProjects({ includeArchived: true })).toHaveLength(2);
  });

  it('renames and moves the folder, updating attached session snapshots', () => {
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const session = store.createSession({ projectId: project.id, workspacePath: folderA });
    const moved = path.join(dir, 'alpha-moved');
    fs.mkdirSync(moved);
    const updated = store.updateProject(project.id, { name: 'Renamed', path: moved });
    expect(updated).toMatchObject({ name: 'Renamed', path: moved });
    const after = store.getSession(session.id)!;
    expect(after.projectId).toBe(project.id);
    expect(after.workspacePath).toBe(moved);
    expect(store.listSessions()[0]?.projectId).toBe(project.id);
  });

  it('unregistering detaches sessions to their folder snapshot and clears the last-project setting', () => {
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const marker = path.join(folderA, 'keep.txt');
    fs.writeFileSync(marker, 'precious');
    const session = store.createSession({ projectId: project.id, workspacePath: folderA });
    store.updateAppSettings({ lastProjectId: project.id });
    expect(store.deleteProject(project.id)).toBe(true);
    expect(store.getProject(project.id)).toBeNull();
    const detached = store.getSession(session.id)!;
    expect(detached.projectId).toBeNull();
    expect(detached.workspacePath).toBe(folderA);
    expect(store.getAppSettings().lastProjectId).toBeNull();
    expect(fs.existsSync(marker)).toBe(true);
    expect(store.deleteProject(project.id)).toBe(false);
  });

  it('purge deletes the project and its sessions with child rows, leaving other projects and files untouched', () => {
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const other = store.createProject({ name: 'Beta', path: folderB });
    const marker = path.join(folderA, 'keep.txt');
    fs.writeFileSync(marker, 'precious');
    const doomed = store.createSession({ projectId: project.id, workspacePath: folderA });
    const spared = store.createSession({ projectId: other.id, workspacePath: folderB });
    const doomedMessage = store.appendMessage(doomed.id, 'user', 'hello purge');
    store.appendMessage(spared.id, 'user', 'hello spared');
    store.addToolCall({
      sessionId: doomed.id,
      messageId: doomedMessage.id,
      tool: 'bash',
      args: { command: 'ls' },
    });
    store.addSnapshot({
      sessionId: doomed.id,
      messageId: doomedMessage.id,
      files: [{ path: 'a.txt', existed: true, content: 'x' }],
    });
    store.addPermissionRule({
      tool: 'bash',
      pattern: '',
      effect: 'allow',
      scope: 'session',
      sessionId: doomed.id,
    });
    store.updateAppSettings({ lastProjectId: project.id });

    const result = store.purgeProject(project.id);

    expect(result).toEqual({ status: 'purged', deletedSessionIds: [doomed.id] });
    expect(store.getProject(project.id)).toBeNull();
    expect(store.getSession(doomed.id)).toBeNull();
    expect(store.getSession(spared.id)?.projectId).toBe(other.id);
    expect(store.getAppSettings().lastProjectId).toBeNull();
    expect(fs.existsSync(marker)).toBe(true);
    // Child rows cascaded with the session, never orphaned.
    expect(store.listPermissionRules(doomed.id)).toEqual([]);
    const raw = new DatabaseSync(path.join(dir, 'test.db'));
    const countFor = (table: string, sessionId: string) =>
      (
        raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(sessionId) as {
          n: number;
        }
      ).n;
    expect(countFor('messages', doomed.id)).toBe(0);
    expect(countFor('tool_calls', doomed.id)).toBe(0);
    expect(countFor('snapshots', doomed.id)).toBe(0);
    expect(countFor('messages', spared.id)).toBe(1);
    raw.close();
    const session = store.getSession(spared.id)!;
    expect(session.messages).toHaveLength(1);
  });

  it('purge rolls back everything while a run owns a project session', () => {
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const session = store.createSession({ projectId: project.id, workspacePath: folderA });
    expect(store.claimSessionRun(session.id, {}, 'owner-1')).toBe(true);

    expect(store.purgeProject(project.id)).toEqual({ status: 'busy' });
    expect(store.getProject(project.id)?.id).toBe(project.id);
    expect(store.getSession(session.id)?.status).toBe('running');
  });

  it('purge deletes a stale running session with no run owner', () => {
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const session = store.createSession({ projectId: project.id, workspacePath: folderA });
    // Simulate a crashed run the stale sweep has not reconciled yet.
    const db = new DatabaseSync(path.join(dir, 'test.db'));
    db.prepare("UPDATE sessions SET status = 'running', run_owner = NULL WHERE id = ?").run(
      session.id,
    );
    db.close();

    expect(store.purgeProject(project.id)).toEqual({
      status: 'purged',
      deletedSessionIds: [session.id],
    });
    expect(store.getSession(session.id)).toBeNull();
  });

  it('purge of a missing project reports not-found', () => {
    expect(store.purgeProject('missing')).toEqual({ status: 'not-found' });
  });

  it('rolls back a folder change that would duplicate another project path', () => {
    store.createProject({ name: 'Alpha', path: folderA });
    const beta = store.createProject({ name: 'Beta', path: folderB });
    expect(() => store.updateProject(beta.id, { path: folderA })).toThrow(/UNIQUE/);
    expect(store.getProject(beta.id)?.path).toBe(folderB);
  });

  it('returns null when updating a missing project', () => {
    expect(store.updateProject('missing', { name: 'Nope' })).toBeNull();
    expect(store.getProject('missing')).toBeNull();
  });
});

describe('app settings repository', () => {
  it('starts unset and merges updates including null clears', () => {
    expect(store.getAppSettings()).toMatchObject({
      defaultProviderId: null,
      defaultModel: null,
      defaultPermissionMode: null,
      lastProjectId: null,
    });
    const updated = store.updateAppSettings({
      defaultProviderId: 'anthropic',
      defaultModel: 'claude-sonnet-5-6',
      defaultPermissionMode: 'plan',
    });
    expect(updated.defaultProviderId).toBe('anthropic');
    expect(updated.defaultModel).toBe('claude-sonnet-5-6');
    expect(updated.updatedAt).not.toBe('');
    const cleared = store.updateAppSettings({ defaultModel: null });
    expect(cleared.defaultModel).toBeNull();
    expect(cleared.defaultProviderId).toBe('anthropic');
    expect(cleared.defaultPermissionMode).toBe('plan');
  });
});

describe('schema v6 migration', () => {
  it('upgrades a v3 database, preserving sessions as scratch', () => {
    const dbPath = path.join(dir, 'v3.db');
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
      VALUES ('v3-session', 'legacy', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 3;`);
    old.close();

    const upgraded = new HarnessStore(dbPath);
    expect(upgraded.schemaApplied()).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(9);
    expect(upgraded.getScratchWorkspaceIdentity('v3-session')).toBeNull();
    const session = upgraded.getSession('v3-session')!;
    expect(session.title).toBe('legacy');
    expect(session.projectId).toBeNull();
    expect(session.workspacePath).toBeNull();
    expect(session.workspaceKind).toBe('scratch');
    expect(upgraded.listProjects()).toEqual([]);
    expect(upgraded.getAppSettings().defaultProviderId).toBeNull();
    upgraded.close();

    const backupDir = path.join(dir, 'backups');
    expect(fs.readdirSync(backupDir).filter((name) => name.endsWith('.db'))).toHaveLength(1);
  });

  it('survives a concurrent migrator adding scratch identity columns mid-read', () => {
    const dbPath = path.join(dir, 'race.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO sessions (id, title, status, created_at, updated_at)
      VALUES ('race-session', 'legacy', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');`);
    seed.close();

    const db1 = new DatabaseSync(dbPath);
    const db2 = new DatabaseSync(dbPath);
    try {
      const originalPrepare = db1.prepare.bind(db1);
      let injected = false;
      db1.prepare = ((sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes('PRAGMA table_info(sessions)') && !injected) {
          const originalAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            const rows = originalAll(...(args as never[]));
            if (!injected) {
              injected = true;
              // The competing migrator lands its columns after db1 has
              // read its snapshot but before db1 writes anything.
              db2.exec('ALTER TABLE sessions ADD COLUMN scratch_workspace_path TEXT');
              db2.exec('ALTER TABLE sessions ADD COLUMN scratch_workspace_dev TEXT');
              db2.exec('ALTER TABLE sessions ADD COLUMN scratch_workspace_ino TEXT');
            }
            return rows;
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof db1.prepare;
      try {
        migrate(db1);
      } finally {
        db1.prepare = originalPrepare;
      }
      expect(injected).toBe(true);
      expect(db1.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 });
    } finally {
      db2.close();
      db1.close();
    }
  });

  it('adds the snapshot workspace path column unbound and backfills session kinds', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT, workspace_path TEXT);
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      INSERT INTO projects (id, path) VALUES ('p1', '/tmp/proj-b');
      INSERT INTO sessions (id, project_id, workspace_path) VALUES
        ('s-attached', 'p1', '/tmp/proj-b'),
        ('s-detached', NULL, '/tmp/proj-a'),
        ('s-scratch', NULL, NULL);
      INSERT INTO snapshots (id, session_id, message_id, created_at) VALUES
        ('snap-attached', 's-attached', 'm1', '2026-01-01T00:00:00.000Z'),
        ('snap-detached', 's-detached', 'm2', '2026-01-01T00:00:00.000Z'),
        ('snap-scratch', 's-scratch', 'm3', '2026-01-01T00:00:00.000Z');
    `);
    migrate(db);
    const rows = db
      .prepare('SELECT id, workspace_path FROM snapshots ORDER BY id')
      .all() as unknown as Array<{ id: string; workspace_path: string | null }>;
    // Legacy capture folders are unknown, so every row stays unbound;
    // assigning the current session or project folder could later permit
    // a cross-folder rewind after a move.
    expect(rows).toEqual([
      { id: 'snap-attached', workspace_path: null },
      { id: 'snap-detached', workspace_path: null },
      { id: 'snap-scratch', workspace_path: null },
    ]);
    const kinds = db
      .prepare('SELECT id, workspace_kind FROM sessions ORDER BY id')
      .all() as unknown as Array<{ id: string; workspace_kind: string }>;
    expect(kinds).toEqual([
      { id: 's-attached', workspace_kind: 'project' },
      { id: 's-detached', workspace_kind: 'project' },
      { id: 's-scratch', workspace_kind: 'scratch' },
    ]);
    db.close();
  });

  it('heals workspace kinds when a rerun finds the column added but backfill skipped', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        workspace_path TEXT,
        workspace_kind TEXT NOT NULL DEFAULT 'scratch'
      );
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        workspace_path TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO sessions (id, project_id, workspace_path) VALUES
        ('s-attached', 'p1', '/tmp/proj-b'),
        ('s-detached', NULL, '/tmp/proj-a'),
        ('s-scratch', NULL, NULL);
    `);
    migrate(db);
    const kinds = db
      .prepare('SELECT id, workspace_kind FROM sessions ORDER BY id')
      .all() as unknown as Array<{ id: string; workspace_kind: string }>;
    expect(kinds).toEqual([
      { id: 's-attached', workspace_kind: 'project' },
      { id: 's-detached', workspace_kind: 'project' },
      { id: 's-scratch', workspace_kind: 'scratch' },
    ]);
    db.close();
  });

  it('leaves legacy snapshot workspace paths unbound when a rerun finds the column present', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        workspace_path TEXT,
        workspace_kind TEXT NOT NULL DEFAULT 'scratch'
      );
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        workspace_path TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO projects (id, path) VALUES ('p1', '/tmp/proj-b');
      INSERT INTO sessions (id, project_id, workspace_path, workspace_kind) VALUES
        ('s-attached', 'p1', '/tmp/proj-b', 'project'),
        ('s-detached', NULL, '/tmp/proj-a', 'project'),
        ('s-scratch', NULL, NULL, 'scratch');
      INSERT INTO snapshots (id, session_id, message_id, workspace_path, created_at) VALUES
        ('snap-attached', 's-attached', 'm1', NULL, '2026-01-01T00:00:00.000Z'),
        ('snap-detached', 's-detached', 'm2', NULL, '2026-01-01T00:00:00.000Z'),
        ('snap-scratch', 's-scratch', 'm3', NULL, '2026-01-01T00:00:00.000Z');
    `);
    migrate(db);
    const rows = db
      .prepare('SELECT id, workspace_path FROM snapshots ORDER BY id')
      .all() as unknown as Array<{ id: string; workspace_path: string | null }>;
    // Legacy capture folders are unknown, so every row stays unbound;
    // assigning the current session or project folder could later permit
    // a cross-folder rewind after a move.
    expect(rows).toEqual([
      { id: 'snap-attached', workspace_path: null },
      { id: 'snap-detached', workspace_path: null },
      { id: 'snap-scratch', workspace_path: null },
    ]);
    db.close();
  });

  it('rolls back the workspace_kind column when its backfill fails, then backfills on rerun', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT, workspace_path TEXT);
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      INSERT INTO sessions (id, project_id, workspace_path) VALUES
        ('s-attached', 'p1', '/tmp/proj-b'),
        ('s-detached', NULL, '/tmp/proj-a'),
        ('s-scratch', NULL, NULL);
      CREATE TRIGGER fail_kind_backfill BEFORE UPDATE ON sessions
      BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;
    `);
    expect(() => migrate(db)).toThrow(/simulated interruption/);
    const columnsAfterFailure = (
      db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columnsAfterFailure).not.toContain('workspace_kind');

    db.exec('DROP TRIGGER fail_kind_backfill');
    migrate(db);
    const kinds = db
      .prepare('SELECT id, workspace_kind FROM sessions ORDER BY id')
      .all() as unknown as Array<{ id: string; workspace_kind: string }>;
    expect(kinds).toEqual([
      { id: 's-attached', workspace_kind: 'project' },
      { id: 's-detached', workspace_kind: 'project' },
      { id: 's-scratch', workspace_kind: 'scratch' },
    ]);
    db.close();
  });

  it('does not bind a legacy project snapshot to the moved-to folder on rerun', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        workspace_path TEXT,
        workspace_kind TEXT NOT NULL DEFAULT 'scratch'
      );
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        workspace_path TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO projects (id, path) VALUES ('p1', '/tmp/proj-b');
      INSERT INTO sessions (id, project_id, workspace_path, workspace_kind) VALUES
        ('s-attached', 'p1', '/tmp/proj-b', 'project');
      INSERT INTO snapshots (id, session_id, message_id, workspace_path, created_at) VALUES
        ('snap-attached', 's-attached', 'm1', NULL, '2026-01-01T00:00:00.000Z');
    `);
    migrate(db);
    migrate(db);
    const rows = db
      .prepare('SELECT id, workspace_path FROM snapshots ORDER BY id')
      .all() as unknown as Array<{ id: string; workspace_path: string | null }>;
    expect(rows).toEqual([{ id: 'snap-attached', workspace_path: null }]);
    db.close();
  });

  it('adds every missing session column to a bare pre-provider table', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);');
    migrate(db);
    const columns = (
      db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toEqual(
      expect.arrayContaining(['provider_id', 'run_owner', 'project_id', 'workspace_path']),
    );
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(['projects', 'app_settings']));
    db.close();
  });
});
