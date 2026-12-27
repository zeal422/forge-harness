import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DELETE as deleteSessionRoute } from '@/app/api/sessions/[id]/route';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { getStore, resetStoreForTests } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';

let workspacesRoot: string;
let previousWorkspaces: string | undefined;
let previousVercel: string | undefined;
let previousVercelEnv: string | undefined;

beforeEach(() => {
  resetStoreForTests();
  workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-ws-'));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
  process.env.HARNESS_WORKSPACES = workspacesRoot;
  previousVercel = process.env.VERCEL;
  previousVercelEnv = process.env.VERCEL_ENV;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
});

afterEach(() => {
  resetStoreForTests();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  if (previousVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = previousVercel;
  if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = previousVercelEnv;
  fs.rmSync(workspacesRoot, { recursive: true, force: true });
  vi.useRealTimers();
});

function seedWithWorkspace() {
  const session = getStore().createSession({ permissionMode: 'auto' });
  const workspace = getWorkspacePath(session.id);
  fs.mkdirSync(workspace, { recursive: true });
  const file = path.join(workspace, 'keep.txt');
  fs.writeFileSync(file, 'precious');
  return { session, workspace, file };
}

function deleteRequest(id: string): Promise<Response> {
  return deleteSessionRoute(
    new Request(`http://localhost/api/sessions/${id}`, { method: 'DELETE' }),
    {
      params: Promise.resolve({ id }),
    },
  );
}

describe('guarded DELETE', () => {
  it('returns 409 and preserves row and workspace while a local run is held', async () => {
    vi.useFakeTimers();
    const { session, file } = seedWithWorkspace();
    const registry = getRunRegistry();
    registry.start(session.id, 'held-run');
    expect(getStore().claimSessionRun(session.id, {}, 'held-run')).toBe(true);
    try {
      const pending = deleteRequest(session.id);
      await vi.advanceTimersByTimeAsync(3_100);
      const res = await pending;
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({ code: 'run-stopping' });
      expect(getStore().getSession(session.id)).not.toBeNull();
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    // Once the run finishes, delete proceeds and removes both.
    registry.finish(session.id, 'completed');
    getStore().releaseSessionRun(session.id, 'held-run', 'idle');
    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(getStore().getSession(session.id)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('proceeds when the held run terminates during the wait', async () => {
    const { session, file } = seedWithWorkspace();
    const registry = getRunRegistry();
    registry.start(session.id, 'short-run');
    expect(getStore().claimSessionRun(session.id, {}, 'short-run')).toBe(true);
    setTimeout(() => {
      registry.finish(session.id, 'completed');
      getStore().releaseSessionRun(session.id, 'short-run', 'idle');
    }, 150);
    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(getStore().getSession(session.id)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('answers 404 for a missing session', async () => {
    const res = await deleteRequest('missing-session');
    expect(res.status).toBe(404);
  });

  it('refuses a fresh persisted running claim under the Vercel predicate, then deletes when stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    try {
      const { session, file } = seedWithWorkspace();
      // Persisted claim with no local run on this instance.
      expect(getStore().claimSessionRun(session.id, {}, 'remote-run')).toBe(true);
      const fresh = await deleteRequest(session.id);
      expect(fresh.status).toBe(409);
      expect(getStore().getSession(session.id)).not.toBeNull();
      expect(fs.existsSync(file)).toBe(true);
      vi.setSystemTime(Date.now() + 301_000);
      const stale = await deleteRequest(session.id);
      expect(stale.status).toBe(200);
      expect(getStore().getSession(session.id)).toBeNull();
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a future-timestamped persisted claim as stale after a backward jump', async () => {
    // Fixture intent: the hour-ahead claim simulates a clock that jumped
    // backward afterward. Stale cleanup treats timestamps beyond the
    // ~5s skew guard as stale so that jump cannot strand an abandoned
    // claim forever. No live owner can be stranded by this: local runs
    // are single-process and Vercel instances do not share a database
    // file, so no active remote owner writes after this instance acts.
    vi.useFakeTimers({ toFake: ['Date'] });
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    try {
      const { session, file } = seedWithWorkspace();
      vi.setSystemTime(Date.now() + 3_600_000);
      expect(getStore().claimSessionRun(session.id, {}, 'future-run')).toBe(true);
      vi.setSystemTime(Date.now() - 3_600_000);
      const res = await deleteRequest(session.id);
      expect(res.status).toBe(200);
      expect(getStore().getSession(session.id)).toBeNull();
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the project folder fully intact when a project session is deleted', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-project-'));
    try {
      const marker = path.join(projectDir, 'keep.txt');
      fs.writeFileSync(marker, 'precious');
      const project = getStore().createProject({ name: 'Keep', path: projectDir });
      const session = getStore().createSession({
        permissionMode: 'auto',
        projectId: project.id,
        workspacePath: projectDir,
      });
      const res = await deleteRequest(session.id);
      expect(res.status).toBe(200);
      expect(getStore().getSession(session.id)).toBeNull();
      expect(fs.readFileSync(marker, 'utf8')).toBe('precious');
      expect(getStore().getProject(project.id)).not.toBeNull();
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('leaves a detached folder intact when its session is deleted after unregister', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-detached-'));
    try {
      const marker = path.join(projectDir, 'keep.txt');
      fs.writeFileSync(marker, 'precious');
      const project = getStore().createProject({ name: 'Detached', path: projectDir });
      const session = getStore().createSession({
        permissionMode: 'auto',
        projectId: project.id,
        workspacePath: projectDir,
      });
      expect(getStore().deleteProject(project.id)).toBe(true);
      const res = await deleteRequest(session.id);
      expect(res.status).toBe(200);
      expect(fs.readFileSync(marker, 'utf8')).toBe('precious');
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('keeps a registered project folder that is a managed scratch directory', async () => {
    const { session, workspace, file } = seedWithWorkspace();
    const canonical = fs.realpathSync(workspace);
    const project = getStore().createProject({ name: 'ScratchProject', path: canonical });
    const projectSession = getStore().createSession({
      permissionMode: 'auto',
      projectId: project.id,
      workspacePath: canonical,
    });
    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(getStore().getSession(session.id)).toBeNull();
    // The folder is a registered project now: deleting its original scratch
    // session must not remove the folder, its files, or the project rows.
    expect(fs.readFileSync(file, 'utf8')).toBe('precious');
    expect(getStore().getProject(project.id)).not.toBeNull();
    expect(getStore().getSession(projectSession.id)).not.toBeNull();
  });

  it('keeps a scratch directory still referenced by a detached session snapshot', async () => {
    const { session, workspace, file } = seedWithWorkspace();
    const canonical = fs.realpathSync(workspace);
    const holder = getStore().createSession({
      permissionMode: 'auto',
      workspacePath: canonical,
    });
    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(getStore().getSession(session.id)).toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe('precious');
    expect(getStore().getSession(holder.id)).not.toBeNull();
  });

  it('keeps a managed directory when a project lives in a descendant folder', async () => {
    const { session, workspace } = seedWithWorkspace();
    const child = path.join(workspace, 'project');
    fs.mkdirSync(child, { recursive: true });
    const marker = path.join(child, 'marker.txt');
    fs.writeFileSync(marker, 'nested project');
    const canonical = fs.realpathSync(child);
    const project = getStore().createProject({ name: 'Nested', path: canonical });
    const projectSession = getStore().createSession({
      permissionMode: 'auto',
      projectId: project.id,
      workspacePath: canonical,
    });
    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(fs.readFileSync(marker, 'utf8')).toBe('nested project');
    expect(getStore().getProject(project.id)).not.toBeNull();
    expect(getStore().getSession(projectSession.id)).not.toBeNull();
  });

  it('keeps a managed directory when a detached session keeps a descendant snapshot', async () => {
    const { session, workspace } = seedWithWorkspace();
    const child = path.join(workspace, 'nested');
    fs.mkdirSync(child, { recursive: true });
    const marker = path.join(child, 'marker.txt');
    fs.writeFileSync(marker, 'nested holder');
    const canonical = fs.realpathSync(child);
    const holder = getStore().createSession({
      permissionMode: 'auto',
      workspacePath: canonical,
    });
    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(fs.readFileSync(marker, 'utf8')).toBe('nested holder');
    expect(getStore().getSession(holder.id)).not.toBeNull();
  });

  it('removes a scratch directory when references lie outside it', async () => {
    const { session, workspace, file } = seedWithWorkspace();
    const parentProject = getStore().createProject({
      name: 'Parent',
      path: fs.realpathSync(workspacesRoot),
    });
    const sibling = path.join(workspacesRoot, 'sibling');
    fs.mkdirSync(sibling, { recursive: true });
    const siblingHolder = getStore().createSession({
      permissionMode: 'auto',
      workspacePath: fs.realpathSync(sibling),
    });
    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(workspace)).toBe(false);
    expect(getStore().getProject(parentProject.id)).not.toBeNull();
    expect(getStore().getSession(siblingHolder.id)).not.toBeNull();
  });

  it('never deletes a re-pointed detached project folder even when its path is the managed path', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-repoint-'));
    try {
      const store = getStore();
      const project = store.createProject({ name: 'Moving', path: projectDir });
      const session = store.createSession({
        permissionMode: 'auto',
        projectId: project.id,
        workspacePath: projectDir,
      });
      const managed = getWorkspacePath(session.id);
      const marker = path.join(managed, 'marker.txt');
      fs.writeFileSync(marker, 'kept through unregister');
      expect(store.updateProject(project.id, { path: fs.realpathSync(managed) })).not.toBeNull();
      expect(store.deleteProject(project.id)).toBe(true);
      const detached = store.getSession(session.id)!;
      expect(detached.projectId).toBeNull();
      expect(detached.workspacePath).toBe(fs.realpathSync(managed));
      expect(detached.workspaceKind).toBe('project');

      const res = await deleteRequest(session.id);
      expect(res.status).toBe(200);
      expect(store.getSession(session.id)).toBeNull();
      expect(fs.readFileSync(marker, 'utf8')).toBe('kept through unregister');
      expect(fs.existsSync(managed)).toBe(true);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('clears the trust row when a deletable scratch session is deleted', async () => {
    const { session, workspace } = seedWithWorkspace();
    const store = getStore();
    store.setWorkspaceTrust(workspace, true);
    expect(store.isWorkspaceTrusted(workspace)).toBe(true);

    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(fs.existsSync(workspace)).toBe(false);
    // The row went with the folder: the untrusted default applies again.
    expect(store.isWorkspaceTrusted(workspace)).toBe(false);
  });

  it('keeps trust rows for project sessions and referenced scratch folders', async () => {
    const store = getStore();
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-project-'));
    try {
      const project = store.createProject({ name: 'Keep', path: projectDir });
      const projectSession = store.createSession({
        projectId: project.id,
        workspacePath: projectDir,
      });
      store.setWorkspaceTrust(projectDir, false);
      const projectRes = await deleteRequest(projectSession.id);
      expect(projectRes.status).toBe(200);
      expect(fs.existsSync(projectDir)).toBe(true);
      expect(store.isWorkspaceTrusted(projectDir)).toBe(false);

      const scratch = seedWithWorkspace();
      const sibling = store.createSession({ workspacePath: scratch.workspace });
      store.setWorkspaceTrust(scratch.workspace, false);
      const scratchRes = await deleteRequest(scratch.session.id);
      expect(scratchRes.status).toBe(200);
      // The sibling still references the folder, so it and its row stay.
      expect(fs.existsSync(scratch.workspace)).toBe(true);
      expect(store.isWorkspaceTrusted(scratch.workspace)).toBe(false);
      expect(store.getSession(sibling.id)).not.toBeNull();
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('does not delete a symlink target trust row when the scratch workspace was replaced', async () => {
    const { session, workspace } = seedWithWorkspace();
    const store = getStore();
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-target-'));
    try {
      store.setWorkspaceTrust(workspace, true);
      store.setWorkspaceTrust(targetDir, true);
      expect(store.isWorkspaceTrusted(targetDir)).toBe(true);
      const scratchKey = path.join(
        fs.realpathSync(path.dirname(workspace)),
        path.basename(workspace),
      );

      fs.rmSync(workspace, { recursive: true, force: true });
      fs.symlinkSync(targetDir, workspace, 'dir');

      const res = await deleteRequest(session.id);
      expect(res.status).toBe(200);
      expect(store.getSession(session.id)).toBeNull();
      // The replacement symlink and its target survive untouched, and the
      // target row was not deleted through the symlink.
      expect(fs.lstatSync(workspace).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(targetDir)).toBe(true);
      expect(store.isWorkspaceTrusted(targetDir)).toBe(true);
      expect(store.isWorkspaceTrustedKey(fs.realpathSync(targetDir))).toBe(true);
      // The original scratch key row was cleared instead.
      expect(store.isWorkspaceTrustedKey(scratchKey)).toBe(false);
    } finally {
      if (fs.existsSync(workspace) && fs.lstatSync(workspace).isSymbolicLink()) {
        fs.unlinkSync(workspace);
      }
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it('refuses to delete through a retargeted symlinked workspaces root', async () => {
    const store = getStore();
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-roota-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-rootb-'));
    const linkRoot = path.join(workspacesRoot, 'link-root');
    try {
      fs.symlinkSync(rootA, linkRoot, 'dir');
      process.env.HARNESS_WORKSPACES = linkRoot;
      const session = store.createSession({ permissionMode: 'auto' });
      const workspace = getWorkspacePath(session.id);
      expect(workspace).toBe(path.join(fs.realpathSync(rootA), session.id));
      fs.writeFileSync(path.join(workspace, 'marker.txt'), 'original');
      store.setWorkspaceTrust(workspace, false);

      // Retarget the root at a replacement tree holding the same session id.
      fs.unlinkSync(linkRoot);
      fs.symlinkSync(rootB, linkRoot, 'dir');
      const replacement = path.join(fs.realpathSync(rootB), session.id);
      fs.mkdirSync(replacement, { recursive: true });
      fs.writeFileSync(path.join(replacement, 'marker.txt'), 'replacement');
      store.setWorkspaceTrust(replacement, false);

      const res = await deleteRequest(session.id);
      expect(res.status).toBe(409);
      expect(store.getSession(session.id)).not.toBeNull();
      expect(fs.readFileSync(path.join(workspace, 'marker.txt'), 'utf8')).toBe('original');
      expect(fs.readFileSync(path.join(replacement, 'marker.txt'), 'utf8')).toBe('replacement');
      expect(store.isWorkspaceTrustedKey(workspace)).toBe(false);
      expect(store.isWorkspaceTrustedKey(replacement)).toBe(false);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('still deletes under an unchanged symlinked workspaces root', async () => {
    const store = getStore();
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-rootok-'));
    const linkRoot = path.join(workspacesRoot, 'link-root-ok');
    try {
      fs.symlinkSync(rootA, linkRoot, 'dir');
      process.env.HARNESS_WORKSPACES = linkRoot;
      const session = store.createSession({ permissionMode: 'auto' });
      const workspace = getWorkspacePath(session.id);
      fs.writeFileSync(path.join(workspace, 'marker.txt'), 'original');
      store.setWorkspaceTrust(workspace, true);

      const res = await deleteRequest(session.id);
      expect(res.status).toBe(200);
      expect(store.getSession(session.id)).toBeNull();
      expect(fs.existsSync(workspace)).toBe(false);
      expect(store.isWorkspaceTrustedKey(workspace)).toBe(false);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  });

  it('keeps session and trust when directory removal fails, then succeeds on retry', async () => {
    const { session, workspace, file } = seedWithWorkspace();
    const store = getStore();
    store.setWorkspaceTrust(workspace, true);
    const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
    error.code = 'EACCES';
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw error;
    });
    try {
      const failed = await deleteRequest(session.id);
      expect(failed.status).toBe(500);
      expect(store.getSession(session.id)).not.toBeNull();
      expect(fs.existsSync(file)).toBe(true);
      expect(store.isWorkspaceTrusted(workspace)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }

    const retry = await deleteRequest(session.id);
    expect(retry.status).toBe(200);
    expect(store.getSession(session.id)).toBeNull();
    expect(fs.existsSync(workspace)).toBe(false);
    expect(store.isWorkspaceTrusted(workspace)).toBe(false);
  });

  it('seeded invariant: identity-changed deletions never remove replacement folders or rows', async () => {
    let state = 0x1234;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const store = getStore();
    const seen = { retarget: 0, finalSymlink: 0, unchanged: 0 };
    for (let iteration = 0; iteration < 12; iteration += 1) {
      const mode = Math.floor(random() * 3);
      const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-inv-a-'));
      const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-inv-b-'));
      const linkRoot = path.join(workspacesRoot, `link-inv-${iteration}`);
      try {
        fs.symlinkSync(rootA, linkRoot, 'dir');
        process.env.HARNESS_WORKSPACES = linkRoot;
        const session = store.createSession({ permissionMode: 'auto' });
        const workspace = getWorkspacePath(session.id);
        fs.writeFileSync(path.join(workspace, 'marker.txt'), 'original');
        store.setWorkspaceTrust(workspace, true);
        const replacement = path.join(fs.realpathSync(rootB), session.id);
        fs.mkdirSync(replacement, { recursive: true });
        fs.writeFileSync(path.join(replacement, 'marker.txt'), 'replacement');
        store.setWorkspaceTrust(replacement, true);

        if (mode === 0) {
          seen.retarget += 1;
          fs.unlinkSync(linkRoot);
          fs.symlinkSync(rootB, linkRoot, 'dir');
          const res = await deleteRequest(session.id);
          expect(res.status).toBe(409);
          expect(store.getSession(session.id)).not.toBeNull();
          expect(fs.readFileSync(path.join(workspace, 'marker.txt'), 'utf8')).toBe('original');
          expect(fs.readFileSync(path.join(replacement, 'marker.txt'), 'utf8')).toBe('replacement');
          expect(store.isWorkspaceTrustedKey(workspace)).toBe(true);
          expect(store.isWorkspaceTrustedKey(replacement)).toBe(true);
        } else if (mode === 1) {
          seen.finalSymlink += 1;
          fs.rmSync(workspace, { recursive: true, force: true });
          fs.symlinkSync(replacement, workspace, 'dir');
          const res = await deleteRequest(session.id);
          expect(res.status).toBe(200);
          expect(store.getSession(session.id)).toBeNull();
          expect(fs.lstatSync(workspace).isSymbolicLink()).toBe(true);
          expect(fs.readFileSync(path.join(replacement, 'marker.txt'), 'utf8')).toBe('replacement');
          expect(store.isWorkspaceTrustedKey(replacement)).toBe(true);
          expect(store.isWorkspaceTrustedKey(workspace)).toBe(false);
        } else {
          seen.unchanged += 1;
          const res = await deleteRequest(session.id);
          expect(res.status).toBe(200);
          expect(store.getSession(session.id)).toBeNull();
          expect(fs.existsSync(workspace)).toBe(false);
          expect(fs.readFileSync(path.join(replacement, 'marker.txt'), 'utf8')).toBe('replacement');
          expect(store.isWorkspaceTrustedKey(workspace)).toBe(false);
        }
      } finally {
        process.env.HARNESS_WORKSPACES = workspacesRoot;
        fs.rmSync(rootA, { recursive: true, force: true });
        fs.rmSync(rootB, { recursive: true, force: true });
      }
    }
    expect(seen.retarget).toBeGreaterThan(0);
    expect(seen.finalSymlink).toBeGreaterThan(0);
    expect(seen.unchanged).toBeGreaterThan(0);
  });

  it('removes the original folder when the root retargets during removal', async () => {
    const store = getStore();
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-race-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-race-b-'));
    const linkRoot = path.join(workspacesRoot, 'link-root-race');
    try {
      fs.symlinkSync(rootA, linkRoot, 'dir');
      process.env.HARNESS_WORKSPACES = linkRoot;
      const session = store.createSession({ permissionMode: 'auto' });
      const workspace = getWorkspacePath(session.id);
      fs.writeFileSync(path.join(workspace, 'marker.txt'), 'original');
      store.setWorkspaceTrust(workspace, true);
      const replacement = path.join(fs.realpathSync(rootB), session.id);
      fs.mkdirSync(replacement, { recursive: true });
      fs.writeFileSync(path.join(replacement, 'marker.txt'), 'replacement');
      store.setWorkspaceTrust(replacement, true);

      // Retarget the root at the removal boundary: after validation, when
      // the route opens the canonical parent to pin the delete, the link
      // flips to rootB. The pinned remove must still hit only rootA/<id>.
      const originalOpenSync = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (String(target) === fs.realpathSync(rootA)) {
          fs.unlinkSync(linkRoot);
          fs.symlinkSync(rootB, linkRoot, 'dir');
        }
        return (originalOpenSync as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.openSync);
      let res: Response;
      try {
        res = await deleteRequest(session.id);
      } finally {
        vi.restoreAllMocks();
      }

      expect(res.status).toBe(200);
      expect(store.getSession(session.id)).toBeNull();
      // The original folder was removed; the replacement survived intact.
      expect(fs.existsSync(workspace)).toBe(false);
      expect(fs.readFileSync(path.join(replacement, 'marker.txt'), 'utf8')).toBe('replacement');
      expect(store.isWorkspaceTrustedKey(workspace)).toBe(false);
      expect(store.isWorkspaceTrustedKey(replacement)).toBe(true);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('refuses deletion when descriptor verification is unavailable', async () => {
    const store = getStore();
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-noproc-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-noproc-b-'));
    const linkRoot = path.join(workspacesRoot, 'link-root-noproc');
    try {
      fs.symlinkSync(rootA, linkRoot, 'dir');
      process.env.HARNESS_WORKSPACES = linkRoot;
      const session = store.createSession({ permissionMode: 'auto' });
      const workspace = getWorkspacePath(session.id);
      fs.writeFileSync(path.join(workspace, 'marker.txt'), 'original');
      store.setWorkspaceTrust(workspace, false);
      const replacement = path.join(fs.realpathSync(rootB), session.id);
      fs.mkdirSync(replacement, { recursive: true });
      fs.writeFileSync(path.join(replacement, 'marker.txt'), 'replacement');
      store.setWorkspaceTrust(replacement, false);

      const originalReadlink = fs.readlinkSync;
      vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (String(target).startsWith('/proc/self/fd/')) {
          // Verification unavailable, and the root retargets meanwhile:
          // path-based fallback would delete the replacement.
          fs.unlinkSync(linkRoot);
          fs.symlinkSync(rootB, linkRoot, 'dir');
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return (originalReadlink as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.readlinkSync);
      let res: Response;
      try {
        res = await deleteRequest(session.id);
      } finally {
        vi.restoreAllMocks();
      }

      expect(res.status).toBe(409);
      expect(store.getSession(session.id)).not.toBeNull();
      expect(fs.readFileSync(path.join(workspace, 'marker.txt'), 'utf8')).toBe('original');
      expect(fs.readFileSync(path.join(replacement, 'marker.txt'), 'utf8')).toBe('replacement');
      expect(store.isWorkspaceTrustedKey(workspace)).toBe(false);
      expect(store.isWorkspaceTrustedKey(replacement)).toBe(false);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('initializes a legacy scratch identity at deletion and deletes normally', async () => {
    const store = getStore();
    // Simulate a pre-v6 row: creation succeeds with no persisted identity.
    vi.spyOn(store, 'recordScratchWorkspaceIdentity').mockImplementation(() => ({
      canonicalPath: '/virtual/not-persisted',
      dev: 1n,
      ino: 2n,
    }));
    let seeded: ReturnType<typeof seedWithWorkspace>;
    try {
      seeded = seedWithWorkspace();
    } finally {
      vi.restoreAllMocks();
    }
    const { session, workspace, file } = seeded;
    expect(store.getScratchWorkspaceIdentity(session.id)).toBeNull();
    store.setWorkspaceTrust(workspace, true);

    const res = await deleteRequest(session.id);
    expect(res.status).toBe(200);
    expect(store.getSession(session.id)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    expect(store.isWorkspaceTrusted(workspace)).toBe(false);
  });

  it('restores a replacement swapped in after the identity stat and refuses', async () => {
    const { session, workspace } = seedWithWorkspace();
    const store = getStore();
    store.setWorkspaceTrust(workspace, false);
    const aside = `${workspace}-aside`;
    fs.writeFileSync(path.join(workspace, 'marker.txt'), 'original');
    const originalStatSync = fs.statSync;
    let swapped = false;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (originalStatSync as (...args: unknown[]) => unknown)(target, ...rest);
      if (!swapped && String(target).startsWith('/proc/self/fd/')) {
        swapped = true;
        fs.renameSync(workspace, aside);
        fs.mkdirSync(workspace);
        fs.writeFileSync(path.join(workspace, 'marker.txt'), 'replacement');
      }
      return result;
    }) as typeof fs.statSync);
    let res: Response;
    try {
      res = await deleteRequest(session.id);
    } finally {
      vi.restoreAllMocks();
    }

    expect(res.status).toBe(409);
    expect(store.getSession(session.id)).not.toBeNull();
    expect(fs.readFileSync(path.join(aside, 'marker.txt'), 'utf8')).toBe('original');
    expect(fs.readFileSync(path.join(workspace, 'marker.txt'), 'utf8')).toBe('replacement');
    expect(store.isWorkspaceTrusted(workspace)).toBe(false);
    expect(
      fs.readdirSync(path.dirname(workspace)).filter((name) => name.startsWith('.forge-delete-')),
    ).toEqual([]);
  });
});
