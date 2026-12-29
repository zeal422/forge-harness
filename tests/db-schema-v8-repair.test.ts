import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HarnessStore } from '@/lib/db';
import { SCHEMA_SQL } from '@/lib/db/schema';
import {
  getScratchWorkspaceIdentity,
  recordScratchWorkspaceIdentity,
} from '@/lib/db/repositories/scratch-identity';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
import type { SessionSummary } from '@/lib/types';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function v7Db(sessionsSql: string, trustSql: string): string {
  const dir = tempDir('forge-v8-repair-');
  const dbPath = path.join(dir, 'harness.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, scratch_workspace_path TEXT, workspace_kind TEXT NOT NULL DEFAULT 'scratch', created_at TEXT, updated_at TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT);
    CREATE TABLE workspace_trust (workspace_path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL);
    ${sessionsSql}
    ${trustSql}
    PRAGMA user_version = 7;
  `);
  db.close();
  return dbPath;
}

function trustKeys(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    return (
      db
        .prepare('SELECT workspace_path FROM workspace_trust ORDER BY workspace_path')
        .all() as Array<{
        workspace_path: string;
      }>
    ).map((row) => row.workspace_path);
  } finally {
    db.close();
  }
}

function withWorkspacesRoot<T>(root: string, run: () => T): T {
  const previous = process.env.HARNESS_WORKSPACES;
  process.env.HARNESS_WORKSPACES = root;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.HARNESS_WORKSPACES;
    else process.env.HARNESS_WORKSPACES = previous;
  }
}

describe('schema v8 trust seed repair', () => {
  it('ignores a non-string stored reference path instead of aborting migration', () => {
    const dir = tempDir('forge-v8-blob-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const dbPath = v7Db(
      `INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', 't', 't');`,
      `INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');`,
    );
    const raw = new DatabaseSync(dbPath);
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?)').run('p-blob', 'Blob', Buffer.from([0xff]));
    raw.prepare('INSERT INTO workspace_trust VALUES (?, ?, ?)').run(Buffer.from([0xfe]), 1, 't');
    raw.close();
    withWorkspacesRoot(realRoot, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        // The stale string row is repaired away; the blob-keyed row is
        // ignored (not string-keyed) and does not abort migration.
        expect(trustKeys(dbPath).filter((key) => typeof key === 'string')).toEqual([]);
      } finally {
        store.close();
      }
    });
  });

  it('removes replacement-root rows under a still-symlinked root, keeping unrelated rows', () => {
    const dir = tempDir('forge-v8-link-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    fs.mkdirSync(path.join(replacement, 's4'), { recursive: true });
    fs.mkdirSync(path.join(replacement, 's5'), { recursive: true });
    const rootLink = path.join(dir, 'rootlink');
    fs.symlinkSync(replacement, rootLink, 'dir');
    const earlier = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'earlier-')));
    const explicit = path.join(dir, 'explicit', 's4');
    const dbPath = v7Db(
      `
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', 't', 't');
      INSERT INTO sessions VALUES ('s5', NULL, '${replacement}/s5', 'scratch', 't', 't');
      INSERT INTO projects VALUES ('p-explicit', 'Explicit', '${explicit}');
      `,
      `
      INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');
      INSERT INTO workspace_trust VALUES ('${replacement}/s5', 1, 't');
      INSERT INTO workspace_trust VALUES ('${earlier}/s4', 1, 't');
      INSERT INTO workspace_trust VALUES ('${explicit}', 1, 't');
      INSERT INTO workspace_trust VALUES ('/unrelated/keep', 1, 't');
      INSERT INTO workspace_trust VALUES ('/unrelated/off', 0, 't');
      `,
    );
    withWorkspacesRoot(rootLink, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        // Current and earlier replacement seeds are gone; the explicit
        // project-backed row and unrelated rows stay.
        expect(trustKeys(dbPath)).toEqual([explicit, '/unrelated/keep', '/unrelated/off'].sort());
      } finally {
        store.close();
      }
    });
  });

  it('keeps a project-referenced derived key under a symlinked root', () => {
    const dir = tempDir('forge-v8-derived-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    fs.mkdirSync(path.join(replacement, 's4'), { recursive: true });
    fs.mkdirSync(path.join(replacement, 's5'), { recursive: true });
    const rootLink = path.join(dir, 'rootlink');
    fs.symlinkSync(replacement, rootLink, 'dir');
    const dbPath = v7Db(
      `
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', 't', 't');
      INSERT INTO sessions VALUES ('s5', NULL, NULL, 'scratch', 't', 't');
      INSERT INTO projects VALUES ('p1', 'Derived', '${replacement}/s4');
      `,
      `
      INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');
      INSERT INTO workspace_trust VALUES ('${replacement}/s5', 1, 't');
      INSERT INTO workspace_trust VALUES ('/unrelated/keep', 1, 't');
      `,
    );
    withWorkspacesRoot(rootLink, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        // The project-referenced replacement/s4 row stays even though it
        // is also s4's derived key; unreferenced s5 is still removed.
        expect(trustKeys(dbPath)).toEqual([`${replacement}/s4`, '/unrelated/keep'].sort());
      } finally {
        store.close();
      }
    });
  });

  it('does not let a stored symlink alias preserve a stale seed under a symlinked root', () => {
    const dir = tempDir('forge-v8-alias-poison-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    fs.mkdirSync(path.join(replacement, 's4'), { recursive: true });
    const alias = path.join(dir, 'alias');
    fs.symlinkSync(path.join(replacement, 's4'), alias, 'dir');
    const rootLink = path.join(dir, 'rootlink');
    fs.symlinkSync(replacement, rootLink, 'dir');
    const dbPath = v7Db(
      `
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', 't', 't');
      INSERT INTO projects VALUES ('p-alias', 'Alias', '${alias}');
      `,
      `INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');`,
    );
    withWorkspacesRoot(rootLink, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([]);
      } finally {
        store.close();
      }
    });
  });

  it('does not let a stored symlink alias preserve a stale seed under a real root', () => {
    const dir = tempDir('forge-v8-alias-real-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    fs.mkdirSync(path.join(replacement, 's4'), { recursive: true });
    const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const alias = path.join(dir, 'alias');
    fs.symlinkSync(path.join(replacement, 's4'), alias, 'dir');
    const dbPath = v7Db(
      `
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', 't', 't');
      INSERT INTO projects VALUES ('p-alias', 'Alias', '${alias}');
      `,
      `
      INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');
      INSERT INTO workspace_trust VALUES ('${realRoot}/s4', 1, 't');
      `,
    );
    withWorkspacesRoot(realRoot, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([`${realRoot}/s4`]);
      } finally {
        store.close();
      }
    });
  });

  it('keeps the legitimate grandfather row under a normal real root', () => {
    const dir = tempDir('forge-v8-real-');
    const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const dbPath = v7Db(
      `INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', 't', 't');`,
      `
      INSERT INTO workspace_trust VALUES ('${realRoot}/s4', 1, 't');
      INSERT INTO workspace_trust VALUES ('${realRoot}/other', 1, 't');
      `,
    );
    withWorkspacesRoot(realRoot, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([`${realRoot}/other`, `${realRoot}/s4`].sort());
      } finally {
        store.close();
      }
    });
  });

  it('removes stale replacement rows when the root was fixed, keeping expected and project-backed rows', () => {
    const dir = tempDir('forge-v8-fixed-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const explicit = path.join(dir, 'explicit', 's4');
    const dbPath = v7Db(
      `
      INSERT INTO sessions VALUES ('s4', NULL, NULL, 'scratch', 't', 't');
      INSERT INTO sessions VALUES ('s9', NULL, '/recorded/s9', 'scratch', 't', 't');
      INSERT INTO projects VALUES ('p1', 'Explicit', '${explicit}');
      `,
      `
      INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');
      INSERT INTO workspace_trust VALUES ('${realRoot}/s4', 1, 't');
      INSERT INTO workspace_trust VALUES ('${explicit}', 1, 't');
      INSERT INTO workspace_trust VALUES ('/recorded/s9', 1, 't');
      INSERT INTO workspace_trust VALUES ('/elsewhere/s4', 0, 't');
      `,
    );
    withWorkspacesRoot(realRoot, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        // The explicit project folder sharing the s4 basename keeps its
        // trust row. The recorded scratch path /recorded/s9 does not
        // back its row: a recorded path may itself be a seed backfilled
        // under a retargeted root, so it fails closed and is removed.
        expect(trustKeys(dbPath)).toEqual([`${realRoot}/s4`, explicit, '/elsewhere/s4'].sort());
      } finally {
        store.close();
      }
    });
  });
  it('repairs stale trust after a real-root backfill recorded the scratch identity', () => {
    const dir = tempDir('forge-v8-backfill-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const dbPath = path.join(dir, 'harness.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      ${SCHEMA_SQL}
      INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('s4', 't', 't', 't');
      INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');
      PRAGMA user_version = 7;
    `);
    raw.close();
    withWorkspacesRoot(realRoot, () => {
      // The session resolves under the restored real root before the
      // upgrade runs, backfilling its recorded scratch identity there.
      const db = new DatabaseSync(dbPath);
      try {
        resolveWorkspaceForSession(
          {
            getProject: () => null,
            getScratchWorkspaceIdentity: (id: string) => getScratchWorkspaceIdentity(db, id),
            recordScratchWorkspaceIdentity: (id: string, identity) => {
              if (identity) recordScratchWorkspaceIdentity(db, id, identity);
              return getScratchWorkspaceIdentity(db, id);
            },
          },
          { id: 's4' } as unknown as SessionSummary,
        );
        expect(getScratchWorkspaceIdentity(db, 's4')?.canonicalPath).toBe(
          path.join(realRoot, 's4'),
        );
      } finally {
        db.close();
      }
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([]);
        expect(store.getScratchWorkspaceIdentity('s4')?.canonicalPath).toBe(
          path.join(realRoot, 's4'),
        );
      } finally {
        store.close();
      }
    });
  });

  it('removes a stale row preserved by a scratch path backfilled under a symlinked root', () => {
    const dir = tempDir('forge-v8-symlink-backfill-');
    const replacement = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'replacement-')));
    fs.mkdirSync(path.join(replacement, 's4'), { recursive: true });
    const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const rootLink = path.join(dir, 'rootlink');
    fs.symlinkSync(replacement, rootLink, 'dir');
    const dbPath = path.join(dir, 'harness.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      ${SCHEMA_SQL}
      INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('s4', 't', 't', 't');
      INSERT INTO workspace_trust VALUES ('${replacement}/s4', 1, 't');
      PRAGMA user_version = 7;
    `);
    raw.close();
    // While the root still symlinks at the replacement, resolution
    // backfills the recorded scratch identity at the replacement path.
    withWorkspacesRoot(rootLink, () => {
      const db = new DatabaseSync(dbPath);
      try {
        resolveWorkspaceForSession(
          {
            getProject: () => null,
            getScratchWorkspaceIdentity: (id: string) => getScratchWorkspaceIdentity(db, id),
            recordScratchWorkspaceIdentity: (id: string, identity) => {
              if (identity) recordScratchWorkspaceIdentity(db, id, identity);
              return getScratchWorkspaceIdentity(db, id);
            },
          },
          { id: 's4' } as unknown as SessionSummary,
        );
        expect(getScratchWorkspaceIdentity(db, 's4')?.canonicalPath).toBe(
          path.join(replacement, 's4'),
        );
      } finally {
        db.close();
      }
    });
    // After the root is restored, the recorded path must not preserve
    // the stale replacement trust row through the repair.
    withWorkspacesRoot(realRoot, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([]);
        expect(store.getScratchWorkspaceIdentity('s4')?.canonicalPath).toBe(
          path.join(replacement, 's4'),
        );
        expect(() =>
          resolveWorkspaceForSession(
            {
              getProject: () => null,
              getScratchWorkspaceIdentity: (id: string) => store.getScratchWorkspaceIdentity(id),
              recordScratchWorkspaceIdentity: (id: string, identity) => {
                if (identity) store.recordScratchWorkspaceIdentity(id, identity);
                return store.getScratchWorkspaceIdentity(id);
              },
            },
            { id: 's4' } as unknown as SessionSummary,
          ),
        ).toThrow(/refusing to use the changed workspace folder/);
      } finally {
        store.close();
      }
    });
  });

  it('ignores a blob stored path during pre-v7 seeding and still seeds valid paths', () => {
    const dir = tempDir('forge-v8-preseed-');
    const canonicalDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'canon-')));
    const dbPath = path.join(dir, 'harness.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, scratch_workspace_path TEXT, workspace_kind TEXT NOT NULL DEFAULT 'scratch', created_at TEXT, updated_at TEXT);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT);
      CREATE TABLE workspace_trust (workspace_path TEXT PRIMARY KEY, trusted INTEGER NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects VALUES ('p-canon', 'Canon', '${canonicalDir}');
      INSERT INTO sessions VALUES ('s-blob', NULL, NULL, 'scratch', 't', 't');
      PRAGMA user_version = 6;
    `);
    db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run('p-blob', 'Blob', Buffer.from([0xff]));
    db.prepare('UPDATE sessions SET scratch_workspace_path = ? WHERE id = ?').run(
      Buffer.from([0xfe]),
      's-blob',
    );
    db.close();
    const store = new HarnessStore(dbPath);
    try {
      expect(store.schemaApplied()).toBe(9);
      expect(trustKeys(dbPath)).toEqual([canonicalDir]);
    } finally {
      store.close();
    }
  });
});

function v6Db(sessionsSql: string): string {
  const dir = tempDir('forge-v6-seed-');
  const dbPath = path.join(dir, 'harness.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_path TEXT, scratch_workspace_path TEXT, workspace_kind TEXT NOT NULL DEFAULT 'scratch', created_at TEXT, updated_at TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT);
    ${sessionsSql}
    PRAGMA user_version = 6;
  `);
  db.close();
  return dbPath;
}

describe('legacy scratch seeding through a real root', () => {
  it('does not seed a scratch folder that now resolves to a replacement target', () => {
    const dir = tempDir('forge-v6-symlink-');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'elsewhere-')));
    fs.symlinkSync(elsewhere, path.join(root, 's-sym'), 'dir');
    const dbPath = v6Db(`INSERT INTO sessions VALUES ('s-sym', NULL, NULL, 'scratch', 't', 't');`);
    withWorkspacesRoot(root, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([]);
      } finally {
        store.close();
      }
    });
  });

  it('skips seeding when the workspaces root cannot be canonicalized', async () => {
    const { vi } = await import('vitest');
    const dir = tempDir('forge-v6-noroot-');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const dbPath = v6Db(`INSERT INTO sessions VALUES ('s-real', NULL, NULL, 'scratch', 't', 't');`);
    const original = fs.realpathSync;
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (path.resolve(String(target)) === root) {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
      return (original as (...a: unknown[]) => string)(target);
    }) as typeof fs.realpathSync);
    try {
      withWorkspacesRoot(root, () => {
        const store = new HarnessStore(dbPath);
        try {
          expect(store.schemaApplied()).toBe(9);
          expect(trustKeys(dbPath)).toEqual([]);
        } finally {
          store.close();
        }
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('seeds the canonical-root spelling when the scratch folder is missing', () => {
    const dir = tempDir('forge-v6-missing-');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const dbPath = v6Db(`INSERT INTO sessions VALUES ('s-miss', NULL, NULL, 'scratch', 't', 't');`);
    withWorkspacesRoot(root, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([path.join(root, 's-miss')]);
      } finally {
        store.close();
      }
    });
  });
});

describe('v7 trust repair with unusable session ids', () => {
  it('skips a session id that cannot derive a managed path under a real root', () => {
    const dir = tempDir('forge-v7-badid-');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const dbPath = v7Db(
      `INSERT INTO sessions VALUES ('bad/id', NULL, NULL, 'scratch', 't', 't');
       INSERT INTO sessions VALUES ('good-1', NULL, NULL, 'scratch', 't', 't');`,
      `INSERT INTO workspace_trust VALUES ('/somewhere/good-1', 1, 't');`,
    );
    withWorkspacesRoot(root, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([]);
      } finally {
        store.close();
      }
    });
  });

  it('skips a session id that cannot derive a managed path under a symlinked root', () => {
    const dir = tempDir('forge-v7-badid-link-');
    const realRoot = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'root-')));
    const linkRoot = path.join(dir, 'root-link');
    fs.symlinkSync(realRoot, linkRoot, 'dir');
    const dbPath = v7Db(
      `INSERT INTO sessions VALUES ('bad/id', NULL, NULL, 'scratch', 't', 't');
       INSERT INTO sessions VALUES ('good-2', NULL, NULL, 'scratch', 't', 't');`,
      `INSERT INTO workspace_trust VALUES ('/somewhere/good-2', 1, 't');`,
    );
    withWorkspacesRoot(linkRoot, () => {
      const store = new HarnessStore(dbPath);
      try {
        expect(store.schemaApplied()).toBe(9);
        expect(trustKeys(dbPath)).toEqual([]);
      } finally {
        store.close();
      }
    });
  });
});
