import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { mapPermissionRule } from '@/lib/db/mappers';
import { canonicalPathKey } from '@/lib/workspace';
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
      expect(store.schemaApplied()).toBe(6);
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
      expect(store.schemaApplied()).toBe(6);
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

  it('creates fresh databases at schema v6 with a trust table', () => {
    const store = new HarnessStore(':memory:');
    try {
      expect(store.schemaApplied()).toBe(6);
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
  it('defaults to trusted and round-trips explicit decisions', () => {
    const store = new HarnessStore(':memory:');
    const dir = tempDir('forge-s4-trust-');
    try {
      expect(store.isWorkspaceTrusted(dir)).toBe(true);
      expect(isWorkspaceTrusted(store, dir)).toBe(true);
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
        expect(store.isWorkspaceTrustedKey(key)).toBe(true);
        store.setWorkspaceTrustKey(key, false);
        expect(store.isWorkspaceTrustedKey(key)).toBe(false);
        expect(store.isWorkspaceTrusted(dir)).toBe(false);
        store.deleteWorkspaceTrust(dir);
        expect(store.isWorkspaceTrustedKey(key)).toBe(true);
        expect(store.isWorkspaceTrusted(dir)).toBe(true);
        // Deleting an absent row is a no-op.
        store.deleteWorkspaceTrust(dir);
        expect(store.isWorkspaceTrustedKey(key)).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      store.close();
    }
  });
});
