import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { recoverStrandedClaims, resolveWorkspaceForSession } from '@/lib/session-workspace';
import { captureWorkspaceIdentity, releaseWorkspaceIdentity } from '@/lib/workspace-identity';
import { getWorkspacePath } from '@/lib/workspace';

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
