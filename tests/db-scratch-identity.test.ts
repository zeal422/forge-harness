import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import {
  birthtimeCapability,
  isManagedWorkspaceReferenced,
  recoverStrandedClaims,
  resolveWorkspaceForSession,
} from '@/lib/session-workspace';
import { captureWorkspaceIdentity, releaseWorkspaceIdentity } from '@/lib/workspace-identity';
import { getWorkspacePath } from '@/lib/workspace';
import type { DatabaseSync } from 'node:sqlite';

let root: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-scratch-id-')));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(root, { recursive: true, force: true });
});

function linkedRoot(name: string): { rootA: string; rootB: string; linkRoot: string } {
  const rootA = path.join(root, `${name}-a`);
  const rootB = path.join(root, `${name}-b`);
  const linkRoot = path.join(root, name);
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.symlinkSync(rootA, linkRoot, 'dir');
  process.env.HARNESS_WORKSPACES = linkRoot;
  return { rootA, rootB, linkRoot };
}

function retarget(linkRoot: string, to: string): void {
  fs.unlinkSync(linkRoot);
  fs.symlinkSync(to, linkRoot, 'dir');
}

describe('scratch workspace identity lifecycle', () => {
  it('fails creation when scratch identity cannot be established', () => {
    linkedRoot('create-fail');
    const store = new HarnessStore(':memory:');
    try {
      const originalMkdir = fs.mkdirSync;
      vi.spyOn(fs, 'mkdirSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        void target;
        void rest;
        void originalMkdir;
      }) as typeof fs.mkdirSync);
      let createdId: string | null = null;
      try {
        expect(() => {
          const session = store.createSession({});
          createdId = session.id;
        }).toThrow(/identity could not be established/);
      } finally {
        vi.restoreAllMocks();
      }
      expect(createdId).toBeNull();
      expect(store.listSessions()).toEqual([]);
      // After the failure clears, creation binds identity normally.
      const session = store.createSession({});
      expect(store.getScratchWorkspaceIdentity(session.id)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it('record returns the stored identity, never an unpersisted candidate', () => {
    const { rootA, rootB, linkRoot } = linkedRoot('record-conflict');
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      expect(workspace).toBe(path.join(fs.realpathSync(rootA), session.id));
      const stored = store.getScratchWorkspaceIdentity(session.id)!;
      expect(stored.canonicalPath).toBe(workspace);

      retarget(linkRoot, rootB);
      const returned = store.recordScratchWorkspaceIdentity(session.id);
      expect(returned).toEqual(stored);
      expect(returned?.canonicalPath).toBe(workspace);
      expect(store.getScratchWorkspaceIdentity(session.id)).toEqual(stored);
    } finally {
      store.close();
    }
  });

  it('resolution rejects a retargeted root and never rebinds the record', () => {
    const { rootB, linkRoot } = linkedRoot('resolve-mismatch');
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const stored = store.getScratchWorkspaceIdentity(session.id)!;
      expect(() => resolveWorkspaceForSession(store, session)).not.toThrow();
      retarget(linkRoot, rootB);
      expect(() => resolveWorkspaceForSession(store, store.getSession(session.id)!)).toThrow(
        /identity no longer matches/,
      );
      expect(store.getScratchWorkspaceIdentity(session.id)).toEqual(stored);
    } finally {
      store.close();
    }
  });

  it('resolution rejects a same-path replacement folder', () => {
    const { linkRoot } = linkedRoot('resolve-replaced');
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      const aside = `${workspace}-aside`;
      fs.renameSync(workspace, aside);
      fs.mkdirSync(workspace);
      expect(() => resolveWorkspaceForSession(store, store.getSession(session.id)!)).toThrow(
        /identity no longer matches/,
      );
      void linkRoot;
    } finally {
      store.close();
    }
  });

  it('legacy backfill records the resolved path even if the root retargets mid-resolution', () => {
    const { rootA, rootB, linkRoot } = linkedRoot('legacy-backfill');
    const store = new HarnessStore(':memory:');
    try {
      // Simulate a pre-v6 row: creation succeeds with no persisted identity.
      vi.spyOn(store, 'recordScratchWorkspaceIdentity').mockImplementation(() => ({
        canonicalPath: '/virtual/not-persisted',
        dev: 1n,
        ino: 2n,
      }));
      let sessionId: string;
      try {
        sessionId = store.createSession({}).id;
      } finally {
        vi.restoreAllMocks();
      }
      expect(store.getScratchWorkspaceIdentity(sessionId)).toBeNull();
      const expectedResolved = path.join(fs.realpathSync(rootA), sessionId);

      const originalStatSync = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (String(target) === expectedResolved) {
          retarget(linkRoot, rootB);
        }
        return (originalStatSync as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.statSync);
      let resolved: string;
      try {
        resolved = resolveWorkspaceForSession(store, store.getSession(sessionId)!);
      } finally {
        vi.restoreAllMocks();
      }
      expect(resolved).toBe(expectedResolved);
      expect(store.getScratchWorkspaceIdentity(sessionId)?.canonicalPath).toBe(resolved);
    } finally {
      store.close();
    }
  });

  it('legacy backfill skips recording when the resolved path is not a directory', () => {
    linkedRoot('legacy-nondir');
    const store = new HarnessStore(':memory:');
    try {
      vi.spyOn(store, 'recordScratchWorkspaceIdentity').mockImplementation(() => ({
        canonicalPath: '/virtual/not-persisted',
        dev: 1n,
        ino: 2n,
      }));
      let sessionId: string;
      try {
        sessionId = store.createSession({}).id;
      } finally {
        vi.restoreAllMocks();
      }
      const fakeStat = { isDirectory: () => false, dev: 1n, ino: 2n } as unknown as fs.BigIntStats;
      vi.spyOn(fs, 'statSync').mockImplementation(
        (() => fakeStat) as unknown as typeof fs.statSync,
      );
      let resolved: string;
      try {
        resolved = resolveWorkspaceForSession(store, store.getSession(sessionId)!);
      } finally {
        vi.restoreAllMocks();
      }
      expect(resolved).toContain(sessionId);
      expect(store.getScratchWorkspaceIdentity(sessionId)).toBeNull();
    } finally {
      store.close();
    }
  });

  it('missing-folder allowance still rejects a retargeted canonical path', () => {
    const { rootB, linkRoot } = linkedRoot('trans-retarget');
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      fs.rmSync(workspace, { recursive: true, force: true });
      retarget(linkRoot, rootB);
      expect(() =>
        resolveWorkspaceForSession(store, store.getSession(session.id)!, {
          allowMissingScratchFolder: true,
        }),
      ).toThrow(/identity no longer matches/);
      // Rejection happens before creation: nothing lands in the new root.
      expect(fs.existsSync(path.join(rootB, session.id))).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe('recoverStrandedClaims', () => {
  function setupClaimed(name: string) {
    const parent = path.join(root, name);
    const folder = path.join(parent, 'ws');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'marker.txt'), 'x');
    const identity = captureWorkspaceIdentity(folder);
    const cleanup = path.join(parent, '.forge-delete-abc');
    fs.mkdirSync(cleanup);
    const claimed = path.join(cleanup, 'ws');
    fs.renameSync(folder, claimed);
    const fdParent = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    return { parent, cleanup, claimed, identity, fdParent };
  }

  it('removes a verified matching claimed folder and its cleanup dir', () => {
    const { parent, cleanup, claimed, identity, fdParent } = setupClaimed('rec-match');
    try {
      expect(recoverStrandedClaims(fdParent, identity)).toBe('recovered');
      expect(fs.existsSync(claimed)).toBe(false);
      expect(fs.existsSync(cleanup)).toBe(false);
      expect(fs.existsSync(parent)).toBe(true);
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });

  it('fails closed on a mismatched claimed folder and deletes nothing', () => {
    const { parent, claimed, identity, fdParent } = setupClaimed('rec-mismatch');
    try {
      const other = path.join(parent, 'other');
      fs.mkdirSync(other);
      fs.rmSync(claimed, { recursive: true, force: true });
      fs.renameSync(other, claimed);
      expect(recoverStrandedClaims(fdParent, identity)).toBe('mismatch');
      expect(fs.existsSync(path.join(claimed, 'marker.txt'))).toBe(false);
      expect(fs.existsSync(claimed)).toBe(true);
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });

  it('fails closed on a symlink candidate without following it', () => {
    const { parent, claimed, identity, fdParent } = setupClaimed('rec-symlink');
    try {
      const target = path.join(parent, 'target');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
      fs.rmSync(claimed, { recursive: true, force: true });
      fs.symlinkSync(target, claimed, 'dir');
      expect(recoverStrandedClaims(fdParent, identity)).toBe('mismatch');
      expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });

  it('fails closed on a symlinked cleanup entry', () => {
    const { parent, identity, fdParent } = setupClaimed('rec-entrylink');
    try {
      const elsewhere = path.join(parent, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, path.join(parent, '.forge-delete-evil'), 'dir');
      expect(recoverStrandedClaims(fdParent, identity)).toBe('mismatch');
      expect(fs.existsSync(elsewhere)).toBe(true);
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });

  it('fails closed on a non-directory candidate', () => {
    const { claimed, identity, fdParent } = setupClaimed('rec-file');
    try {
      fs.rmSync(claimed, { recursive: true, force: true });
      fs.writeFileSync(claimed, 'not a dir');
      expect(recoverStrandedClaims(fdParent, identity)).toBe('mismatch');
      expect(fs.readFileSync(claimed, 'utf8')).toBe('not a dir');
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });

  it('fails closed when the candidate cannot be lstat-ed', () => {
    const { claimed, identity, fdParent } = setupClaimed('rec-eacces');
    try {
      const originalLstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (String(target).endsWith('/ws')) {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return (originalLstat as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.lstatSync);
      let outcome: string;
      try {
        outcome = recoverStrandedClaims(fdParent, identity);
      } finally {
        vi.restoreAllMocks();
      }
      expect(outcome).toBe('mismatch');
      expect(fs.existsSync(path.join(claimed, 'marker.txt'))).toBe(true);
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });

  it('reports failed when removing a verified claim throws', () => {
    const { claimed, identity, fdParent } = setupClaimed('rec-rmfail');
    try {
      vi.spyOn(fs, 'rmSync').mockImplementation(() => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      });
      let outcome: string;
      try {
        outcome = recoverStrandedClaims(fdParent, identity);
      } finally {
        vi.restoreAllMocks();
      }
      expect(outcome).toBe('failed');
      expect(fs.existsSync(path.join(claimed, 'marker.txt'))).toBe(true);
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });

  it('reports absent when no cleanup entries exist', () => {
    const parent = path.join(root, 'rec-absent');
    fs.mkdirSync(parent, { recursive: true });
    const folder = path.join(parent, 'ws');
    fs.mkdirSync(folder);
    const identity = captureWorkspaceIdentity(folder);
    const fdParent = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      expect(recoverStrandedClaims(fdParent, identity)).toBe('absent');
    } finally {
      fs.closeSync(fdParent);
      releaseWorkspaceIdentity(identity);
    }
  });
});

describe('scratch identity branch coverage', () => {
  it('captureScratchWorkspaceIdentity returns null for a non-directory stat', async () => {
    const { captureScratchWorkspaceIdentity } = await import('@/lib/session-workspace');
    const fakeStat = { isDirectory: () => false, dev: 1n, ino: 2n } as unknown as fs.BigIntStats;
    vi.spyOn(fs, 'statSync').mockImplementation((() => fakeStat) as unknown as typeof fs.statSync);
    try {
      expect(captureScratchWorkspaceIdentity('some-session-id')).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('recovery ignores a cleanup entry that vanishes before lstat', async () => {
    const { recoverStrandedClaims: recover } = await import('@/lib/session-workspace');
    const { captureWorkspaceIdentity: capture, releaseWorkspaceIdentity: release } =
      await import('@/lib/workspace-identity');
    const parent = path.join(root, 'rec-vanished');
    const folder = path.join(parent, 'ws');
    fs.mkdirSync(folder, { recursive: true });
    const identity = capture(folder);
    const cleanup = path.join(parent, '.forge-delete-abc');
    fs.mkdirSync(cleanup);
    fs.renameSync(folder, path.join(cleanup, 'ws'));
    const fdParent = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const originalLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).endsWith('.forge-delete-abc')) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return (originalLstat as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.lstatSync);
    try {
      expect(recover(fdParent, identity)).toBe('absent');
      expect(fs.existsSync(path.join(cleanup, 'ws'))).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.closeSync(fdParent);
      release(identity);
    }
  });

  it('recovery tidies an empty cleanup dir with no claimed folder', async () => {
    const { recoverStrandedClaims: recover } = await import('@/lib/session-workspace');
    const { captureWorkspaceIdentity: capture, releaseWorkspaceIdentity: release } =
      await import('@/lib/workspace-identity');
    const parent = path.join(root, 'rec-empty');
    const folder = path.join(parent, 'ws');
    fs.mkdirSync(folder, { recursive: true });
    const identity = capture(folder);
    const cleanup = path.join(parent, '.forge-delete-abc');
    fs.mkdirSync(cleanup);
    const fdParent = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      expect(recover(fdParent, identity)).toBe('absent');
      expect(fs.existsSync(cleanup)).toBe(false);
    } finally {
      fs.closeSync(fdParent);
      release(identity);
    }
  });

  it('missing-folder recovery throws when the identity transition cannot persist', async () => {
    const { rootA } = (() => {
      const a = path.join(root, 'trans-fail-a');
      fs.mkdirSync(a, { recursive: true });
      process.env.HARNESS_WORKSPACES = a;
      return { rootA: a };
    })();
    void rootA;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const stored = store.getScratchWorkspaceIdentity(session.id)!;
      const workspace = getWorkspacePath(session.id);
      fs.rmSync(workspace, { recursive: true, force: true });
      vi.spyOn(store, 'transitionScratchWorkspaceIdentity').mockImplementation(() => false);
      try {
        expect(() =>
          resolveWorkspaceForSession(store, store.getSession(session.id)!, {
            allowMissingScratchFolder: true,
          }),
        ).toThrow(/identity no longer matches/);
      } finally {
        vi.restoreAllMocks();
      }
      expect(store.getScratchWorkspaceIdentity(session.id)).toEqual(stored);
    } finally {
      store.close();
    }
  });
});

describe('managed workspace reference query', () => {
  function managedDir(): string {
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed, { recursive: true });
    return managed;
  }

  it('blocks deletion references that are equal or nested, not parents or siblings', () => {
    const cases: Array<{ name: string; path: (managed: string) => string; expected: boolean }> = [
      { name: 'project equal', path: (m) => m, expected: true },
      { name: 'project nested', path: (m) => path.join(m, 'sub'), expected: true },
      { name: 'project parent', path: (m) => path.dirname(m), expected: false },
      {
        name: 'project sibling',
        path: (m) => path.join(path.dirname(m), 'other'),
        expected: false,
      },
      { name: 'session equal', path: (m) => m, expected: true },
      { name: 'session nested', path: (m) => path.join(m, 'deep', 'folder'), expected: true },
      { name: 'session sibling', path: (m) => `${m}-sibling`, expected: false },
    ];
    for (const item of cases) {
      const store = new HarnessStore(':memory:');
      try {
        const managed = managedDir();
        const candidate = item.path(managed);
        if (item.name.startsWith('project')) {
          store.createProject({ name: item.name, path: candidate });
        } else {
          store.createSession({ workspacePath: candidate });
        }
        expect(isManagedWorkspaceReferenced(store, managed, 'self-session'), item.name).toBe(
          item.expected,
        );
      } finally {
        store.close();
      }
    }
  });

  it('counts archived projects and honors the excluded session', () => {
    const store = new HarnessStore(':memory:');
    try {
      const managed = managedDir();
      const archived = store.createProject({ name: 'Old', path: path.join(managed, 'old') });
      store.updateProject(archived.id, { archived: true });
      expect(isManagedWorkspaceReferenced(store, managed, 'self-session')).toBe(true);
      const other = store.createSession({ workspacePath: managed });
      expect(isManagedWorkspaceReferenced(store, managed, other.id)).toBe(true);
      store.deleteProject(archived.id);
      // The only remaining reference is the excluded session itself.
      expect(isManagedWorkspaceReferenced(store, managed, other.id)).toBe(false);
      expect(isManagedWorkspaceReferenced(store, managed, 'self-session')).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe('scratch birthtime identity', () => {
  it('captures genuine birth time for a fresh folder even when birth equals ctime', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      const actual = fs.statSync(workspace, { bigint: true });
      const stored = store.getScratchWorkspaceIdentity(session.id)!;
      // A positive birthtimeNs alone proves nothing: ctime-fallback
      // filesystems report ctime there. Only a probe-verified genuine
      // filesystem records a birth time; fallback records null.
      if (birthtimeCapability(workspace) === 'genuine') {
        expect(actual.birthtimeNs).toBeGreaterThan(0n);
        expect(stored.birthtimeNs).toBe(actual.birthtimeNs);
      } else {
        expect(stored.birthtimeNs).toBeNull();
      }
    } finally {
      store.close();
    }
  });

  it('rejects a same-path replacement even when dev and ino are reused', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      fs.renameSync(workspace, path.join(root, `${session.id}-aside`));
      fs.mkdirSync(workspace);
      // Fresh replacement: birth == ctime at check time either way.
      // Whether the distinct stored birth rejects it depends on the
      // probe-verified capability branch below.
      const replacement = fs.statSync(workspace, { bigint: true });
      // Simulate inode reuse with a known distinct nonzero stored
      // birth time, independent of filesystem timestamp tick precision
      // (and meaningful even where birth time reports zero).
      const bogusBirth = replacement.birthtimeNs + 12345n;
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare(
        'UPDATE sessions SET scratch_workspace_dev = ?, scratch_workspace_ino = ?, scratch_workspace_birth_ns = ? WHERE id = ?',
      ).run(
        replacement.dev.toString(),
        replacement.ino.toString(),
        bogusBirth.toString(),
        session.id,
      );
      if (birthtimeCapability(workspace) !== 'fallback') {
        // Genuine enforces the recorded birth; unknown (probe failed)
        // also rejects when a birth time is recorded.
        expect(() => resolveWorkspaceForSession(store, store.getSession(session.id)!)).toThrow(
          /identity no longer matches/,
        );
      } else {
        // Confirmed fallback is device/inode only: matching dev/ino
        // resolves despite bogus birth, mismatched dev/ino rejects.
        expect(resolveWorkspaceForSession(store, store.getSession(session.id)!)).toBe(workspace);
        db.prepare('UPDATE sessions SET scratch_workspace_ino = ? WHERE id = ?').run(
          (replacement.ino + 999n).toString(),
          session.id,
        );
        expect(() => resolveWorkspaceForSession(store, store.getSession(session.id)!)).toThrow(
          /identity no longer matches/,
        );
      }
    } finally {
      store.close();
    }
  });
});

describe('scratch birthtime legacy paths', () => {
  it('records and transitions identities without birth time as null', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({ workspacePath: '/tmp/forge-legacy-ws' });
      const recorded = store.recordScratchWorkspaceIdentity(session.id, {
        canonicalPath: '/tmp/forge-legacy-ws',
        dev: 11n,
        ino: 22n,
      });
      expect(recorded).toMatchObject({ canonicalPath: '/tmp/forge-legacy-ws', birthtimeNs: null });
      expect(
        store.transitionScratchWorkspaceIdentity(
          session.id,
          { canonicalPath: '/tmp/forge-legacy-ws', dev: 11n, ino: 22n, birthtimeNs: null },
          { canonicalPath: '/tmp/forge-legacy-ws', dev: 33n, ino: 44n },
        ),
      ).toBe(true);
      expect(store.getScratchWorkspaceIdentity(session.id)).toMatchObject({
        dev: 33n,
        ino: 44n,
        birthtimeNs: null,
      });
    } finally {
      store.close();
    }
  });

  it('backfills birth time on first resolution of a legacy record', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      const actual = fs.statSync(workspace, { bigint: true });
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare('UPDATE sessions SET scratch_workspace_birth_ns = NULL WHERE id = ?').run(
        session.id,
      );
      expect(store.getScratchWorkspaceIdentity(session.id)?.birthtimeNs).toBeNull();
      // No metadata touch: a genuine fresh folder legitimately has
      // birth == ctime, and adoption must still work for it. On a
      // ctime-fallback filesystem adoption records null instead.
      resolveWorkspaceForSession(store, store.getSession(session.id)!);
      if (birthtimeCapability(workspace) === 'genuine') {
        expect(store.getScratchWorkspaceIdentity(session.id)?.birthtimeNs).toBe(actual.birthtimeNs);
      } else {
        expect(store.getScratchWorkspaceIdentity(session.id)?.birthtimeNs).toBeNull();
      }
    } finally {
      store.close();
    }
  });

  it('capture returns null birth time when the filesystem reports zero', async () => {
    process.env.HARNESS_WORKSPACES = root;
    const { captureScratchWorkspaceIdentity } = await import('@/lib/session-workspace');
    const fakeStat = {
      isDirectory: () => true,
      dev: 11n,
      ino: 22n,
      birthtimeNs: 0n,
    } as unknown as fs.BigIntStats;
    vi.spyOn(fs, 'statSync').mockImplementation((() => fakeStat) as unknown as typeof fs.statSync);
    try {
      const captured = captureScratchWorkspaceIdentity('some-session-id');
      expect(captured).toMatchObject({ dev: 11n, ino: 22n, birthtimeNs: null });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('scratch birthtime zero-reporting paths', () => {
  function zeroBirthStat(workspace: string): void {
    const original = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (original as (...args: unknown[]) => fs.BigIntStats)(target, ...rest);
      if (String(target) === workspace) {
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          birthtimeNs: 0n,
        } as fs.BigIntStats;
      }
      return result;
    }) as typeof fs.statSync);
  }

  it('reads a stored zero birth time as null', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare("UPDATE sessions SET scratch_workspace_birth_ns = '0' WHERE id = ?").run(
        session.id,
      );
      expect(store.getScratchWorkspaceIdentity(session.id)?.birthtimeNs).toBeNull();
    } finally {
      store.close();
    }
  });

  it('skips legacy backfill when the folder reports zero birth time', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare('UPDATE sessions SET scratch_workspace_birth_ns = NULL WHERE id = ?').run(
        session.id,
      );
      zeroBirthStat(workspace);
      try {
        resolveWorkspaceForSession(store, store.getSession(session.id)!);
      } finally {
        vi.restoreAllMocks();
      }
      expect(store.getScratchWorkspaceIdentity(session.id)?.birthtimeNs).toBeNull();
    } finally {
      store.close();
    }
  });

  it('records null birth time on the legacy record path when stat reports zero', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      let captured: ReturnType<typeof store.getScratchWorkspaceIdentity> = null;
      vi.spyOn(store, 'getScratchWorkspaceIdentity').mockImplementation(() => null);
      vi.spyOn(store, 'recordScratchWorkspaceIdentity').mockImplementation((_id, identity) => {
        captured = identity ?? null;
        return captured;
      });
      zeroBirthStat(workspace);
      try {
        resolveWorkspaceForSession(store, store.getSession(session.id)!);
      } finally {
        vi.restoreAllMocks();
      }
      expect(captured).toMatchObject({ canonicalPath: workspace, birthtimeNs: null });
    } finally {
      store.close();
    }
  });

  it('transitions to null birth time when the recreated folder reports zero', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      const stored = store.getScratchWorkspaceIdentity(session.id)!;
      if (!stored.birthtimeNs) return;
      fs.rmSync(workspace, { recursive: true, force: true });
      zeroBirthStat(workspace);
      try {
        const resolved = resolveWorkspaceForSession(store, store.getSession(session.id)!, {
          allowMissingScratchFolder: true,
        });
        expect(resolved).toBe(workspace);
      } finally {
        vi.restoreAllMocks();
      }
      expect(store.getScratchWorkspaceIdentity(session.id)?.birthtimeNs).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe('missing-folder recovery to a snapshot folder', () => {
  it('refuses to transition the record when resolution lands on a different path', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      const stored = store.getScratchWorkspaceIdentity(session.id)!;
      const snapshotDir = path.join(root, 'snapshot-folder');
      fs.mkdirSync(snapshotDir);
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare('UPDATE sessions SET workspace_path = ? WHERE id = ?').run(
        snapshotDir,
        session.id,
      );
      fs.rmSync(workspace, { recursive: true, force: true });
      expect(() =>
        resolveWorkspaceForSession(store, store.getSession(session.id)!, {
          allowMissingScratchFolder: true,
        }),
      ).toThrow(/identity no longer matches/);
      // The record was not rebound to the snapshot folder.
      expect(store.getScratchWorkspaceIdentity(session.id)).toEqual(stored);
      expect(fs.existsSync(snapshotDir)).toBe(true);
    } finally {
      store.close();
    }
  });
});
