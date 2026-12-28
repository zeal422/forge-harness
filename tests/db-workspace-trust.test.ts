import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { migrate } from '@/lib/db/schema';
import { mapPermissionRule } from '@/lib/db/mappers';
import { canonicalPathKey } from '@/lib/workspace';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
import type { SessionSummary } from '@/lib/types';
import { isWorkspaceTrusted, setWorkspaceTrust, workspaceTrustKey } from '@/lib/workspace-trust';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function oldDb(name: string, permissionRulesSql: string, inserts: string, version: number): string {
  const dir = tempDir(name);
  const dbPath = path.join(dir, 'harness.db');
  const db = new DatabaseSync(dbPath);
  // Legacy fixture: historical column defaults are the migration input.
  db.exec(`
    CREATE TABLE sessions (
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
    ${permissionRulesSql}
    ${inserts}
    PRAGMA user_version = ${version};`);
  db.close();
  return dbPath;
}

describe('permission_rules schema v5 migration', () => {
  it('migrates a pre-FK v2 table: project becomes global, orphans drop, FK enforced', () => {
    const dbPath = oldDb(
      'forge-s4-v2-',
      `CREATE TABLE permission_rules (
        id TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        pattern TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'project',
        session_id TEXT,
        created_at TEXT NOT NULL
      );`,
      `INSERT INTO permission_rules VALUES
        ('r-project', 'bash', 'proj*', 'allow', 'project', 'ghost-session', '2026-01-01T00:00:00.000Z'),
        ('r-session', 'bash', 'sess*', 'ask', 'session', 'keep-session', '2026-01-01T00:00:00.000Z'),
        ('r-orphan', 'bash', 'orphan*', 'allow', 'session', 'ghost-session', '2026-01-01T00:00:00.000Z');`,
      2,
    );
    const store = new HarnessStore(dbPath);
    try {
      expect(store.schemaApplied()).toBe(8);
      const all = store.listPermissionRules('keep-session');
      expect(all.map((rule) => rule.pattern).sort()).toEqual(['proj*', 'sess*']);
      const project = all.find((rule) => rule.pattern === 'proj*')!;
      expect(project.scope).toBe('global');
      expect(project.sessionId).toBeNull();
      expect(project.workspacePath).toBeNull();
      const session = all.find((rule) => rule.pattern === 'sess*')!;
      expect(session.scope).toBe('session');
      expect(session.effect).toBe('ask');
      expect(session.sessionId).toBe('keep-session');
      // Cascade now applies on the upgraded database too.
      store.deleteSession('keep-session');
      expect(store.listPermissionRules().map((rule) => rule.pattern)).toEqual(['proj*']);
      // Raw table check: scope-filtered listing could hide a surviving
      // session row, so assert the physical rows directly. Only the
      // migrated global (formerly project) rule remains.
      const raw = new DatabaseSync(dbPath);
      try {
        const rows = raw
          .prepare('SELECT id, scope, session_id FROM permission_rules ORDER BY id')
          .all() as unknown as Array<{
          id: string;
          scope: string;
          session_id: string | null;
        }>;
        expect(rows).toEqual([{ id: 'r-project', scope: 'global', session_id: null }]);
      } finally {
        raw.close();
      }
    } finally {
      store.close();
    }
  });

  it('rebuilds a pre-FK table that already has workspace_path, preserving it', () => {
    const dbPath = oldDb(
      'forge-s4-wspath-',
      `CREATE TABLE permission_rules (
        id TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        pattern TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'workspace',
        session_id TEXT,
        workspace_path TEXT,
        created_at TEXT NOT NULL
      );`,
      `INSERT INTO permission_rules VALUES
        ('r-ws', 'bash', 'ws*', 'allow', 'workspace', NULL, '/tmp/ws-keep', '2026-01-01T00:00:00.000Z'),
        ('r-project', 'bash', 'proj*', 'deny', 'project', 'ghost-session', NULL, '2026-01-01T00:00:00.000Z');`,
      4,
    );
    const store = new HarnessStore(dbPath);
    try {
      const listed = store.listPermissionRules(undefined, '/tmp/ws-keep');
      expect(listed.map((rule) => rule.pattern)).toEqual(['ws*', 'proj*']);
      expect(listed[0]).toMatchObject({ scope: 'workspace', workspacePath: '/tmp/ws-keep' });
      expect(listed[1]).toMatchObject({ scope: 'global', workspacePath: null });
      const raw = new DatabaseSync(dbPath);
      try {
        const fks = raw
          .prepare('PRAGMA foreign_key_list(permission_rules)')
          .all() as unknown as Array<{
          table: string;
          from: string;
        }>;
        expect(fks.some((fk) => fk.table === 'sessions' && fk.from === 'session_id')).toBe(true);
      } finally {
        raw.close();
      }
    } finally {
      store.close();
    }
  });

  it('migrates a v4 table with the FK but no workspace_path column', () => {
    const dbPath = oldDb(
      'forge-s4-v4-',
      `CREATE TABLE permission_rules (
        id TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        pattern TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'project',
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );`,
      `INSERT INTO permission_rules VALUES
        ('r-project', 'bash', 'proj*', 'deny', 'project', NULL, '2026-01-01T00:00:00.000Z'),
        ('r-session', 'bash', 'sess*', 'allow', 'session', 'keep-session', '2026-01-01T00:00:00.000Z');`,
      4,
    );
    const store = new HarnessStore(dbPath);
    try {
      expect(store.schemaApplied()).toBe(8);
      const rule = store.listPermissionRules()[0]!;
      expect(rule.scope).toBe('global');
      expect(rule.workspacePath).toBeNull();
      // The rebuilt table accepts workspace-scoped rows with the new column.
      const added = store.addPermissionRule({
        tool: 'bash',
        pattern: 'ws*',
        effect: 'ask',
        scope: 'workspace',
        workspacePath: '/tmp/ws-a',
      });
      expect(added.workspacePath).toBe('/tmp/ws-a');
      expect(store.listPermissionRules(undefined, '/tmp/ws-a').map((r) => r.pattern)).toEqual([
        'proj*',
        'ws*',
      ]);
      expect(store.listPermissionRules(undefined, '/tmp/ws-b').map((r) => r.pattern)).toEqual([
        'proj*',
      ]);
    } finally {
      store.close();
    }
  });

  it('creates fresh databases at schema v8 with a trust table', () => {
    const store = new HarnessStore(':memory:');
    try {
      expect(store.schemaApplied()).toBe(8);
      store.setWorkspaceTrust('/tmp/somewhere', false);
      expect(store.isWorkspaceTrusted('/tmp/somewhere')).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe('permission rule scopes', () => {
  it('dedupes across scope, session, and workspace_path', () => {
    const store = new HarnessStore(':memory:');
    try {
      const sessionA = store.createSession();
      const sessionB = store.createSession();
      const base = { tool: 'bash', pattern: 'ls *', effect: 'allow' as const };
      const global1 = store.addPermissionRule(base);
      const global2 = store.addPermissionRule(base);
      expect(global2.id).toBe(global1.id);
      expect(global1.scope).toBe('global');
      const ws1 = store.addPermissionRule({ ...base, scope: 'workspace', workspacePath: '/ws/a' });
      const ws2 = store.addPermissionRule({ ...base, scope: 'workspace', workspacePath: '/ws/a' });
      const wsOther = store.addPermissionRule({
        ...base,
        scope: 'workspace',
        workspacePath: '/ws/b',
      });
      const sessA = store.addPermissionRule({
        ...base,
        scope: 'session',
        sessionId: sessionA.id,
      });
      const sessB = store.addPermissionRule({
        ...base,
        scope: 'session',
        sessionId: sessionB.id,
      });
      const ids = new Set([global1.id, ws1.id, wsOther.id, sessA.id, sessB.id]);
      expect(ids.size).toBe(5);
      expect(ws2.id).toBe(ws1.id);
      // Effect participates in dedupe too.
      const ask = store.addPermissionRule({ ...base, effect: 'ask' });
      expect(ask.id).not.toBe(global1.id);
    } finally {
      store.close();
    }
  });

  it('lists global always, workspace only on match, session only on match', () => {
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession();
      store.addPermissionRule({ tool: 'bash', pattern: 'g*', effect: 'allow' });
      store.addPermissionRule({
        tool: 'bash',
        pattern: 'w*',
        effect: 'allow',
        scope: 'workspace',
        workspacePath: '/ws/a',
      });
      store.addPermissionRule({
        tool: 'bash',
        pattern: 's*',
        effect: 'allow',
        scope: 'session',
        sessionId: session.id,
      });
      const patterns = (rules: ReturnType<typeof store.listPermissionRules>) =>
        rules.map((rule) => rule.pattern);
      expect(patterns(store.listPermissionRules())).toEqual(['g*']);
      expect(patterns(store.listPermissionRules(undefined, '/ws/a'))).toEqual(['g*', 'w*']);
      expect(patterns(store.listPermissionRules(undefined, '/ws/b'))).toEqual(['g*']);
      expect(patterns(store.listPermissionRules(session.id))).toEqual(['g*', 's*']);
      expect(patterns(store.listPermissionRules(session.id, '/ws/a'))).toEqual(['g*', 'w*', 's*']);
      expect(patterns(store.listPermissionRules('other-session', '/ws/a'))).toEqual(['g*', 'w*']);
    } finally {
      store.close();
    }
  });

  it('normalizes a legacy project scope input to global', () => {
    const store = new HarnessStore(':memory:');
    try {
      const rule = store.addPermissionRule({
        tool: 'bash',
        pattern: 'legacy*',
        effect: 'allow',
        scope: 'project' as unknown as 'global',
      });
      expect(rule.scope).toBe('global');
      expect(store.listPermissionRules().map((entry) => entry.pattern)).toEqual(['legacy*']);
    } finally {
      store.close();
    }
  });

  it('rejects workspace rules without a usable workspace path', () => {
    const store = new HarnessStore(':memory:');
    try {
      const badPaths: unknown[] = [undefined, null, '', '   ', 42, {}, []];
      for (const workspacePath of badPaths) {
        expect(() =>
          store.addPermissionRule({
            tool: 'bash',
            pattern: 'nowhere*',
            effect: 'allow',
            scope: 'workspace',
            workspacePath: workspacePath as string,
          }),
        ).toThrow(/Workspace-scoped permission rules require a workspace path/);
      }
      // No rejected call inserted a row.
      expect(store.listPermissionRules(null, '/some/workspace')).toEqual([]);
      const global = store.addPermissionRule({
        tool: 'bash',
        pattern: 'nowhere*',
        effect: 'allow',
        scope: 'global',
      });
      expect(global.scope).toBe('global');
      expect(global.workspacePath).toBeNull();
      const legacy = store.addPermissionRule({
        tool: 'bash',
        pattern: 'legacy*',
        effect: 'allow',
        scope: 'project' as unknown as 'global',
      });
      expect(legacy.scope).toBe('global');
      const scoped = store.addPermissionRule({
        tool: 'bash',
        pattern: 'scoped*',
        effect: 'allow',
        scope: 'workspace',
        workspacePath: '/some/workspace',
      });
      expect(scoped.workspacePath).toBe('/some/workspace');
      expect(
        store.listPermissionRules(null, '/some/workspace').map((rule) => rule.pattern),
      ).toEqual(['nowhere*', 'legacy*', 'scoped*']);
    } finally {
      store.close();
    }
  });

  it('maps legacy rows defensively until migration rewrites them', () => {
    const base = {
      id: 'r1',
      tool: 'bash',
      pattern: 'x*',
      effect: 'allow',
      session_id: 'sess-1',
      workspace_path: null,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    expect(mapPermissionRule({ ...base, scope: 'project' }).scope).toBe('global');
    expect(mapPermissionRule({ ...base, scope: 'project' }).sessionId).toBeNull();
    const workspace = mapPermissionRule({ ...base, scope: 'workspace' });
    expect(workspace.scope).toBe('workspace');
    expect(workspace.workspacePath).toBeNull();
  });

  it('normalizes scope owners: global drops session and workspace, workspace drops session', () => {
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession();
      const global = store.addPermissionRule({
        tool: 'bash',
        pattern: 'g*',
        effect: 'allow',
        scope: 'global',
        sessionId: session.id,
        workspacePath: '/ws/a',
      });
      expect(global.sessionId).toBeNull();
      expect(global.workspacePath).toBeNull();
      const workspace = store.addPermissionRule({
        tool: 'bash',
        pattern: 'w*',
        effect: 'allow',
        scope: 'workspace',
        sessionId: session.id,
        workspacePath: '/ws/a',
      });
      expect(workspace.sessionId).toBeNull();
      expect(workspace.workspacePath).toBe('/ws/a');
      // Session deletion cascades only session rules.
      store.deleteSession(session.id);
      expect(store.listPermissionRules(undefined, '/ws/a').map((r) => r.pattern)).toEqual([
        'g*',
        'w*',
      ]);
    } finally {
      store.close();
    }
  });
});

describe('workspace trust store', () => {
  it('defaults to untrusted and round-trips explicit decisions', () => {
    const store = new HarnessStore(':memory:');
    const dir = tempDir('forge-s4-trust-');
    try {
      expect(store.isWorkspaceTrusted(dir)).toBe(false);
      expect(isWorkspaceTrusted(store, dir)).toBe(false);
      setWorkspaceTrust(store, dir, false);
      expect(store.isWorkspaceTrusted(dir)).toBe(false);
      expect(isWorkspaceTrusted(store, dir)).toBe(false);
      setWorkspaceTrust(store, dir, true);
      expect(store.isWorkspaceTrusted(dir)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('keys trust by canonical path so symlinked aliases share one row', () => {
    const store = new HarnessStore(':memory:');
    const dir = tempDir('forge-s4-trust-alias-');
    const alias = path.join(dir, '..', `alias-${path.basename(dir)}`);
    fs.symlinkSync(dir, alias, 'dir');
    dirs.push(alias);
    try {
      expect(workspaceTrustKey(alias)).toBe(canonicalPathKey(dir));
      store.setWorkspaceTrust(alias, false);
      expect(store.isWorkspaceTrusted(dir)).toBe(false);
      expect(store.isWorkspaceTrusted(`${dir}/`)).toBe(false);
    } finally {
      store.close();
    }
  });

  it('keeps trust rows independent per workspace', () => {
    const store = new HarnessStore(':memory:');
    const a = tempDir('forge-s4-trust-a-');
    const b = tempDir('forge-s4-trust-b-');
    try {
      store.setWorkspaceTrust(a, false);
      store.setWorkspaceTrust(b, true);
      expect(store.isWorkspaceTrusted(a)).toBe(false);
      expect(store.isWorkspaceTrusted(b)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('exact-key trust methods and delete round-trip without re-canonicalizing', () => {
    const store = new HarnessStore(':memory:');
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-key-'));
      try {
        const key = canonicalPathKey(dir);
        expect(store.isWorkspaceTrustedKey(key)).toBe(false);
        store.setWorkspaceTrustKey(key, false);
        expect(store.isWorkspaceTrustedKey(key)).toBe(false);
        expect(store.isWorkspaceTrusted(dir)).toBe(false);
        store.deleteWorkspaceTrust(dir);
        expect(store.isWorkspaceTrustedKey(key)).toBe(false);
        expect(store.isWorkspaceTrusted(dir)).toBe(false);
        // Deleting an absent row is a no-op.
        store.deleteWorkspaceTrust(dir);
        expect(store.isWorkspaceTrustedKey(key)).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      store.close();
    }
  });
});

describe('schema v7 trust seeding', () => {
  it('grandfathers known folders once and leaves later folders untrusted', () => {
    const dir = tempDir('forge-v7-seed-');
    const dbPath = path.join(dir, 'harness.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, scratch_workspace_path TEXT, scratch_workspace_dev TEXT, scratch_workspace_ino TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT);
      CREATE TABLE workspace_trust (workspace_path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects (id, name, path) VALUES ('p1', 'Known', '/known/project');
      INSERT INTO sessions VALUES ('s1', '/known/session-folder', NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions VALUES ('s2', '/explicit/off', NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions VALUES ('bad/id', NULL, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions VALUES ('s3', NULL, '/recorded/scratch-a', '111', '222', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions VALUES ('s4', NULL, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO workspace_trust VALUES ('/explicit/off', 0, '2026-01-01T00:00:00.000Z');
      PRAGMA user_version = 6;
    `);
    seed.close();

    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = dir;
    const upgraded = new HarnessStore(dbPath);
    try {
      expect(upgraded.schemaApplied()).toBe(8);
      expect(upgraded.isWorkspaceTrustedKey('/known/project')).toBe(true);
      expect(upgraded.isWorkspaceTrustedKey('/known/session-folder')).toBe(true);
      // An explicit untrusted decision is never overwritten by seeding.
      expect(upgraded.isWorkspaceTrustedKey('/explicit/off')).toBe(false);
      expect(upgraded.isWorkspaceTrustedKey('/never/seen')).toBe(false);
      // Existing scratch sessions are known folders too. A recorded
      // scratch path seeds trust for that recorded folder only, never
      // for a folder derived from the current (possibly retargeted)
      // workspaces root: s3 stays bound to /recorded/scratch-a, so the
      // current-root path is not trusted and resolution still refuses.
      // Unrecorded scratch rows derive their managed path at migration
      // time. The invalid scratch id seeded before s3/s4 is skipped
      // fail-closed and does not abort seeding for the rows after it.
      expect(upgraded.isWorkspaceTrustedKey('/recorded/scratch-a')).toBe(true);
      expect(upgraded.isWorkspaceTrustedKey(path.join(dir, 's3'))).toBe(false);
      expect(upgraded.isWorkspaceTrustedKey(path.join(dir, 's4'))).toBe(true);
      expect(upgraded.isWorkspaceTrustedKey(path.join(dir, 'bad/id'))).toBe(false);
      expect(() =>
        resolveWorkspaceForSession(upgraded, { id: 's3' } as unknown as SessionSummary),
      ).toThrow(/identity no longer matches/);
      upgraded.createProject({ name: 'Later', path: '/later/project' });
      expect(upgraded.isWorkspaceTrustedKey(path.join(dir, 'brand-new-scratch'))).toBe(false);
    } finally {
      upgraded.close();
    }

    // Seeding ran only for the v6 upgrade: a folder first registered
    // after it does not become trusted on the next startup.
    const reopened = new HarnessStore(dbPath);
    try {
      expect(reopened.isWorkspaceTrustedKey('/later/project')).toBe(false);
      expect(reopened.isWorkspaceTrustedKey('/known/project')).toBe(true);
    } finally {
      reopened.close();
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
    }
  });
});

describe('schema v7 seeding failure', () => {
  it('rolls back and rethrows when the trust table cannot accept seeded rows', () => {
    const dir = tempDir('forge-v7-seed-fail-');
    const dbPath = path.join(dir, 'harness.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT);
        CREATE TABLE workspace_trust (workspace_path TEXT PRIMARY KEY, updated_at TEXT NOT NULL);
        INSERT INTO projects (id, name, path) VALUES ('p1', 'Known', '/known/project');
        PRAGMA user_version = 6;
      `);
      expect(() => migrate(db)).toThrow(/trusted/);
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_trust').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe('schema v7 scratch seed insert failure', () => {
  it('aborts and rolls back when a scratch trust insert fails', () => {
    const dir = tempDir('forge-v7-scratch-seed-fail-');
    const dbPath = path.join(dir, 'harness.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, scratch_workspace_path TEXT, workspace_kind TEXT NOT NULL DEFAULT 'scratch', created_at TEXT, updated_at TEXT);
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT);
        CREATE TABLE workspace_trust (workspace_path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO projects (id, name, path) VALUES ('p1', 'Known', '/known/project');
        INSERT INTO sessions VALUES ('s3', NULL, '/recorded/scratch-a', 'scratch', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        CREATE TRIGGER block_scratch_seed BEFORE INSERT ON workspace_trust
        WHEN NEW.workspace_path = '/recorded/scratch-a'
        BEGIN SELECT RAISE(ABORT, 'scratch seed blocked'); END;
        PRAGMA user_version = 6;
      `);
      expect(() => migrate(db)).toThrow(/scratch seed blocked/);
      // The whole seeding transaction rolled back: no partial v7, and
      // the earlier project seed insert is gone with the scratch one.
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM workspace_trust').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe('schema v7 alias-safe trust seeding', () => {
  function seedDb(extraSql: string): string {
    const dir = tempDir('forge-v7-alias-');
    const dbPath = path.join(dir, 'harness.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, scratch_workspace_path TEXT, workspace_kind TEXT NOT NULL DEFAULT 'scratch', created_at TEXT, updated_at TEXT);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT);
      CREATE TABLE workspace_trust (workspace_path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL);
      ${extraSql}
      PRAGMA user_version = 6;
    `);
    db.close();
    return dbPath;
  }

  function trustKeys(dbPath: string): string[] {
    const db = new DatabaseSync(dbPath);
    try {
      return (
        db.prepare('SELECT workspace_path FROM workspace_trust').all() as Array<{
          workspace_path: string;
        }>
      ).map((row) => row.workspace_path);
    } finally {
      db.close();
    }
  }

  it('does not seed stored symlink aliases or their targets', () => {
    const dir = tempDir('forge-v7-alias-targets-');
    const aliasTarget = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'target-')));
    const canonicalDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'canon-')));
    const alias = path.join(dir, 'alias');
    fs.symlinkSync(aliasTarget, alias, 'dir');
    const dbPath = seedDb(`
      INSERT INTO projects (id, name, path) VALUES ('p-alias', 'Alias', '${alias}');
      INSERT INTO projects (id, name, path) VALUES ('p-canon', 'Canon', '${canonicalDir}');
      INSERT INTO sessions VALUES ('s-alias', '${alias}', NULL, 'project', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions VALUES ('s-rec', NULL, '${alias}', 'scratch', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    const store = new HarnessStore(dbPath);
    try {
      expect(store.schemaApplied()).toBe(8);
      const keys = trustKeys(dbPath);
      expect(keys).not.toContain(alias);
      expect(keys).not.toContain(aliasTarget);
      // A stored canonical existing path still seeds normally.
      expect(keys).toContain(canonicalDir);
    } finally {
      store.close();
    }
  });

  it('still derives unrecorded scratch trust through a normal real root', () => {
    const dir = tempDir('forge-v7-realroot-');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    fs.mkdirSync(path.join(root, 's4'), { recursive: true });
    const dbPath = seedDb(`
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = root;
    try {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(8);
        expect(trustKeys(dbPath)).toContain(path.join(root, 's4'));
      } finally {
        store.close();
      }
    } finally {
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
    }
  });

  it('seeds the canonical root key when an ancestor is symlinked but the root is real', () => {
    const dir = tempDir('forge-v7-ancestor-');
    const realAncestor = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'ancestor-')));
    const realRoot = path.join(realAncestor, 'root');
    fs.mkdirSync(realRoot, { recursive: true });
    const ancestorLink = path.join(dir, 'ancestor-link');
    fs.symlinkSync(realAncestor, ancestorLink, 'dir');
    const dbPath = seedDb(`
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = path.join(ancestorLink, 'root');
    try {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(8);
        const keys = trustKeys(dbPath);
        // Missing folder s4 seeds under the canonical root, so the key
        // still matches after the folder is created and canonicalized.
        expect(keys).toContain(path.join(realRoot, 's4'));
        expect(keys).not.toContain(path.join(ancestorLink, 'root', 's4'));
      } finally {
        store.close();
      }
    } finally {
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
    }
  });

  it('skips unrecorded scratch derivation through a symlinked workspaces root', () => {
    const dir = tempDir('forge-v7-rootlink-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    // The replacement target folder exists, so a guard that only
    // checked folder existence would seed it: this pins the root guard.
    fs.mkdirSync(path.join(replacement, 's4'), { recursive: true });
    const rootLink = path.join(dir, 'rootlink');
    fs.symlinkSync(replacement, rootLink, 'dir');
    const dbPath = seedDb(`
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = rootLink;
    try {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(8);
        const keys = trustKeys(dbPath);
        expect(keys).not.toContain(path.join(replacement, 's4'));
        expect(keys).not.toContain(path.join(rootLink, 's4'));
        expect(keys).toEqual([]);
      } finally {
        store.close();
      }
    } finally {
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
    }
  });
});

describe('schema v8 concurrent migrator', () => {
  it('does not reseed when a concurrent migrator completes v8 first', () => {
    const dir = tempDir('forge-v7-concurrent-');
    const dbPath = path.join(dir, 'harness.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT);
      CREATE TABLE workspace_trust (workspace_path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects (id, name, path) VALUES ('p1', 'Known', '/known/project');
      INSERT INTO sessions VALUES ('s1', '/known/session-folder', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      PRAGMA user_version = 6;
    `);
    seed.close();

    const db1 = new DatabaseSync(dbPath);
    const db2 = new DatabaseSync(dbPath);
    const db1SeedInserts: string[] = [];
    let injected = false;
    const originalPrepare = db1.prepare.bind(db1);
    db1.prepare = ((sql: string) => {
      const stmt = originalPrepare(sql);
      if (injected && sql.includes('INSERT OR IGNORE INTO workspace_trust')) {
        db1SeedInserts.push(sql);
      }
      return stmt;
    }) as typeof db1.prepare;
    const originalExec = db1.exec.bind(db1);
    let begins = 0;
    db1.exec = ((sql: string) => {
      if (sql === 'BEGIN IMMEDIATE') {
        begins += 1;
        if (begins === 3 && !injected) {
          injected = true;
          // The competing migrator completes the whole v8 upgrade
          // (seed plus version marker) just before db1 takes its
          // seeding write lock (the third BEGIN IMMEDIATE in migrate:
          // workspace_kind backfill, scratch columns, then seeding).
          migrate(db2);
        }
      }
      return originalExec(sql);
    }) as typeof db1.exec;
    try {
      migrate(db1);
      expect(injected).toBe(true);
      // db1 re-read the version under its lock, saw v8 complete, and
      // ran no seeding inserts of its own.
      expect(db1SeedInserts).toEqual([]);
      expect(db1.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
      const trust = db1
        .prepare('SELECT workspace_path, trusted FROM workspace_trust ORDER BY workspace_path')
        .all() as unknown as Array<{ workspace_path: string; trusted: number }>;
      expect(trust).toEqual([
        { workspace_path: '/known/project', trusted: 1 },
        { workspace_path: '/known/session-folder', trusted: 1 },
      ]);
    } finally {
      db1.prepare = originalPrepare;
      db1.exec = originalExec;
      db2.close();
      db1.close();
    }
  });
});
