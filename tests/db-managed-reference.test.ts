import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HarnessStore } from '@/lib/db';
import { isManagedWorkspaceReferenced } from '@/lib/session-workspace';

let root: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-managed-plan-')));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('managed reference query plan', () => {
  it('uses bounded index searches with an upper bound on both lookups', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const managed = path.join(root, 'managed');
      fs.mkdirSync(managed, { recursive: true });
      store.createProject({ name: 'Filler', path: path.join(root, 'filler-project') });
      for (let i = 0; i < 20; i += 1) {
        store.createSession({ workspacePath: path.join(root, `filler-${i}`) });
      }
      const db = (store as unknown as { db: DatabaseSync }).db;
      const originalPrepare = db.prepare.bind(db);
      const seen: Array<{ sql: string; params: unknown[] }> = [];
      db.prepare = ((sql: string) => {
        const stmt = originalPrepare(sql);
        if (sql.includes('FROM projects') || sql.includes('FROM sessions')) {
          const originalAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            seen.push({ sql, params: args });
            return originalAll(...(args as never[]));
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof db.prepare;
      let candidates: ReturnType<typeof store.managedReferencePaths>;
      try {
        candidates = store.managedReferencePaths(managed, 'exclude-session');
      } finally {
        db.prepare = originalPrepare;
      }
      expect(candidates).toEqual({ projects: [], sessions: [] });
      const referenceQueries = seen.filter(
        (entry) => entry.sql.includes('UNION') && entry.params.length >= 3,
      );
      expect(referenceQueries).toHaveLength(2);
      for (const query of referenceQueries) {
        // The actual call carried the two-sided bounds: lower prefix and
        // its successor upper bound.
        expect(query.params).toContain(`${managed}/`);
        expect(query.params).toContain(`${managed}0`);
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
          .all(...(query.params as never[])) as Array<{ detail: string }>;
        const detail = plan.map((row) => row.detail).join('\n');
        expect(detail).not.toContain('SCAN');
        expect(detail).toContain('SEARCH');
        expect(detail).toContain('<?');
      }
    } finally {
      store.close();
    }
  });
});

describe('managed reference alias fallback', () => {
  function aliasSetup(name: string): { managed: string; alias: string } {
    const managed = path.join(root, `${name}-managed`);
    const nested = path.join(managed, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    const alias = path.join(root, `${name}-alias`);
    fs.symlinkSync(nested, alias, 'dir');
    return { managed, alias };
  }

  it('blocks deletion for a project path that is a symlink alias into the managed folder', () => {
    const store = new HarnessStore(':memory:');
    try {
      const { managed, alias } = aliasSetup('project-alias');
      store.createProject({ name: 'Alias', path: alias });
      expect(isManagedWorkspaceReferenced(store, managed, 'self-session')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('blocks deletion for another session snapshot that is a symlink alias into the managed folder', () => {
    const store = new HarnessStore(':memory:');
    try {
      const { managed, alias } = aliasSetup('session-alias');
      const other = store.createSession({ workspacePath: alias });
      expect(isManagedWorkspaceReferenced(store, managed, 'self-session')).toBe(true);
      // The excluded session's own alias reference alone does not block.
      expect(isManagedWorkspaceReferenced(store, managed, other.id)).toBe(false);
    } finally {
      store.close();
    }
  });
});
