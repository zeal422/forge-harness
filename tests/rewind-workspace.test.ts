import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POST as rewindSession } from '@/app/api/sessions/[id]/rewind/route';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { getStore, resetStoreForTests } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';

let dir: string;
let folderA: string;
let folderB: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  resetStoreForTests();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rewind-ws-')));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
  process.env.HARNESS_WORKSPACES = dir;
  folderA = path.join(dir, 'alpha');
  folderB = path.join(dir, 'beta');
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });
});

afterEach(() => {
  resetStoreForTests();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(dir, { recursive: true, force: true });
});

function rewindRequest(id: string, messageId: string, mode: string): Promise<Response> {
  return rewindSession(
    new Request(`http://localhost/api/sessions/${id}/rewind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, mode }),
    }),
    { params: Promise.resolve({ id }) },
  );
}

function projectSession(projectId: string, workspacePath: string) {
  const store = getStore();
  const session = store.createSession({
    permissionMode: 'auto',
    projectId,
    workspacePath,
  });
  const anchor = store.appendMessage(session.id, 'user', 'before');
  const later = store.appendMessage(session.id, 'assistant', 'after');
  return { session, anchor, later };
}

describe('rewind workspace guards', () => {
  it('blocks file rewind while a sibling session runs in the same project folder', async () => {
    const store = getStore();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const { session, anchor, later } = projectSession(project.id, folderA);
    const sibling = store.createSession({
      permissionMode: 'auto',
      projectId: project.id,
      workspacePath: folderA,
    });
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'captured a' }],
      workspacePath: folderA,
    });
    fs.writeFileSync(path.join(folderA, 'a.txt'), 'changed a');

    const registry = getRunRegistry();
    registry.start(sibling.id, 'sibling-run', folderA);
    try {
      const res = await rewindRequest(session.id, anchor.id, 'both');
      expect(res.status).toBe(409);
      expect(await res.text()).toContain('Another session is running in this workspace');
      // Nothing moved: files and transcript both untouched.
      expect(fs.readFileSync(path.join(folderA, 'a.txt'), 'utf8')).toBe('changed a');
      expect(
        getStore()
          .getSession(session.id)!
          .messages.map((m) => m.id),
      ).toEqual([anchor.id, later.id]);
    } finally {
      registry.finish(sibling.id, 'completed');
    }

    // Once the sibling run ends, the same rewind proceeds.
    const res = await rewindRequest(session.id, anchor.id, 'code');
    expect(res.status).toBe(200);
    expect(fs.readFileSync(path.join(folderA, 'a.txt'), 'utf8')).toBe('captured a');
  });

  it('does not block rewind for a sibling run in a different folder', async () => {
    const store = getStore();
    const projectA = store.createProject({ name: 'Alpha', path: folderA });
    const projectB = store.createProject({ name: 'Beta', path: folderB });
    const { session, anchor, later } = projectSession(projectA.id, folderA);
    const sibling = store.createSession({
      permissionMode: 'auto',
      projectId: projectB.id,
      workspacePath: folderB,
    });
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'captured a' }],
      workspacePath: folderA,
    });
    fs.writeFileSync(path.join(folderA, 'a.txt'), 'changed a');

    const registry = getRunRegistry();
    registry.start(sibling.id, 'sibling-run', folderB);
    try {
      const res = await rewindRequest(session.id, anchor.id, 'code');
      expect(res.status).toBe(200);
      expect(fs.readFileSync(path.join(folderA, 'a.txt'), 'utf8')).toBe('captured a');
    } finally {
      registry.finish(sibling.id, 'completed');
    }
  });

  it('blocks parent and child workspaces from rewinding over nested active runs', async () => {
    const store = getStore();
    const parent = path.join(dir, 'parent');
    const child = path.join(parent, 'child');
    fs.mkdirSync(child, { recursive: true });
    const parentProject = store.createProject({ name: 'Parent', path: parent });
    const childProject = store.createProject({ name: 'Child', path: child });
    const parentSession = projectSession(parentProject.id, parent);
    store.addSnapshot({
      sessionId: parentSession.session.id,
      messageId: parentSession.later.id,
      files: [{ path: 'p.txt', existed: true, content: 'parent captured' }],
      workspacePath: parent,
    });
    fs.writeFileSync(path.join(parent, 'p.txt'), 'parent changed');
    const childSession = projectSession(childProject.id, child);
    store.addSnapshot({
      sessionId: childSession.session.id,
      messageId: childSession.later.id,
      files: [{ path: 'c.txt', existed: true, content: 'child captured' }],
      workspacePath: child,
    });
    fs.writeFileSync(path.join(child, 'c.txt'), 'child changed');

    const registry = getRunRegistry();
    registry.start(childSession.session.id, 'child-run', child);
    try {
      const parentRewind = await rewindRequest(
        parentSession.session.id,
        parentSession.anchor.id,
        'code',
      );
      expect(parentRewind.status).toBe(409);
      expect(await parentRewind.text()).toContain('Another session is running in this workspace');
      expect(fs.readFileSync(path.join(parent, 'p.txt'), 'utf8')).toBe('parent changed');
    } finally {
      registry.finish(childSession.session.id, 'completed');
    }

    registry.start(parentSession.session.id, 'parent-run', parent);
    try {
      const childRewind = await rewindRequest(
        childSession.session.id,
        childSession.anchor.id,
        'code',
      );
      expect(childRewind.status).toBe(409);
      expect(fs.readFileSync(path.join(child, 'c.txt'), 'utf8')).toBe('child changed');
    } finally {
      registry.finish(parentSession.session.id, 'completed');
    }
  });

  it('refuses a snapshot from a folder later replaced by a symlink to the new workspace', async () => {
    const store = getStore();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const { session, anchor, later } = projectSession(project.id, folderA);
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'from folder a' }],
      workspacePath: folderA,
    });
    expect(store.updateProject(project.id, { path: folderB })).not.toBeNull();
    fs.writeFileSync(path.join(folderB, 'a.txt'), 'folder b current');
    fs.rmSync(folderA, { recursive: true, force: true });
    fs.symlinkSync(folderB, folderA, 'dir');

    const res = await rewindRequest(session.id, anchor.id, 'code');
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('different workspace folder');
    expect(fs.readFileSync(path.join(folderB, 'a.txt'), 'utf8')).toBe('folder b current');
  });

  it('keeps the same-session guard ahead of the workspace check', async () => {
    const store = getStore();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const { session, anchor } = projectSession(project.id, folderA);
    const registry = getRunRegistry();
    registry.start(session.id, 'own-run', folderA);
    try {
      const res = await rewindRequest(session.id, anchor.id, 'code');
      expect(res.status).toBe(409);
      expect(await res.text()).toContain('Stop the running agent before rewinding');
    } finally {
      registry.finish(session.id, 'completed');
    }
  });

  it('refuses snapshots captured in the pre-move folder and leaves the new folder untouched', async () => {
    const store = getStore();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const { session, anchor, later } = projectSession(project.id, folderA);
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'from folder a' }],
      workspacePath: folderA,
    });
    fs.writeFileSync(path.join(folderA, 'a.txt'), 'folder a current');
    fs.writeFileSync(path.join(folderB, 'a.txt'), 'folder b current');

    // Moving the project rewrites the session resolution to folder B.
    expect(store.updateProject(project.id, { path: folderB })).not.toBeNull();

    const codeRes = await rewindRequest(session.id, anchor.id, 'code');
    expect(codeRes.status).toBe(409);
    expect(await codeRes.text()).toContain('different workspace folder');
    expect(fs.readFileSync(path.join(folderB, 'a.txt'), 'utf8')).toBe('folder b current');
    expect(fs.readFileSync(path.join(folderA, 'a.txt'), 'utf8')).toBe('folder a current');

    // Both mode refuses too, and the transcript stays intact.
    const bothRes = await rewindRequest(session.id, anchor.id, 'both');
    expect(bothRes.status).toBe(409);
    expect(
      getStore()
        .getSession(session.id)!
        .messages.map((m) => m.id),
    ).toEqual([anchor.id, later.id]);
    expect(fs.readFileSync(path.join(folderB, 'a.txt'), 'utf8')).toBe('folder b current');
  });

  it('refuses an unbound snapshot on a moved and unregistered project session', async () => {
    const store = getStore();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const { session, anchor, later } = projectSession(project.id, folderA);
    // Legacy row with no bound folder, as an interrupted migration leaves it.
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'from folder a' }],
    });
    expect(store.updateProject(project.id, { path: folderB })).not.toBeNull();
    expect(store.deleteProject(project.id)).toBe(true);
    const detached = getStore().getSession(session.id)!;
    expect(detached.projectId).toBeNull();
    expect(detached.workspaceKind).toBe('project');
    expect(detached.workspacePath).toBe(folderB);
    fs.writeFileSync(path.join(folderB, 'a.txt'), 'folder b current');

    const res = await rewindRequest(session.id, anchor.id, 'code');
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('different workspace folder');
    expect(fs.readFileSync(path.join(folderB, 'a.txt'), 'utf8')).toBe('folder b current');
  });

  it('rewinds a snapshot captured after the folder move', async () => {
    const store = getStore();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const { session, anchor, later } = projectSession(project.id, folderA);
    expect(store.updateProject(project.id, { path: folderB })).not.toBeNull();
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'folder b captured' }],
      workspacePath: folderB,
    });
    fs.writeFileSync(path.join(folderB, 'a.txt'), 'folder b changed');

    const res = await rewindRequest(session.id, anchor.id, 'code');
    expect(res.status).toBe(200);
    expect(fs.readFileSync(path.join(folderB, 'a.txt'), 'utf8')).toBe('folder b captured');
  });

  it('still refuses an unbound project snapshot after a folder move and a migration rerun', async () => {
    const store = getStore();
    const project = store.createProject({ name: 'Alpha', path: folderA });
    const { session, anchor, later } = projectSession(project.id, folderA);
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'from folder a' }],
    });
    expect(store.updateProject(project.id, { path: folderB })).not.toBeNull();
    fs.writeFileSync(path.join(folderB, 'a.txt'), 'folder b current');

    // Reopening reruns migrate; it must not bind the unknown-origin
    // snapshot to the moved-to folder.
    resetStoreForTests();
    const reopened = getStore();
    expect(reopened.listSnapshots(session.id)[0]?.workspacePath ?? null).toBeNull();

    const res = await rewindRequest(session.id, anchor.id, 'code');
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('different workspace folder');
    expect(fs.readFileSync(path.join(folderB, 'a.txt'), 'utf8')).toBe('folder b current');
  });

  it('refuses rewind after the symlinked workspaces ancestor is retargeted', async () => {
    const realA = path.join(dir, 'real-a');
    const realB = path.join(dir, 'real-b');
    fs.mkdirSync(realA, { recursive: true });
    fs.mkdirSync(realB, { recursive: true });
    const link = path.join(dir, 'link');
    fs.symlinkSync(realA, link, 'dir');
    process.env.HARNESS_WORKSPACES = link;
    const store = getStore();
    const session = store.createSession();
    const anchor = store.appendMessage(session.id, 'user', 'before');
    const later = store.appendMessage(session.id, 'assistant', 'after');
    const workspaceA = getWorkspacePath(session.id);
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'from real a' }],
      workspacePath: workspaceA,
    });
    fs.writeFileSync(path.join(workspaceA, 'a.txt'), 'changed a');

    fs.rmSync(link);
    fs.symlinkSync(realB, link, 'dir');
    const workspaceB = getWorkspacePath(session.id);
    fs.writeFileSync(path.join(workspaceB, 'a.txt'), 'current b');

    const res = await rewindRequest(session.id, anchor.id, 'code');
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('different workspace folder');
    expect(fs.readFileSync(path.join(realB, session.id, 'a.txt'), 'utf8')).toBe('current b');
  });

  it('still rewinds legacy unbound snapshots for scratch sessions', async () => {
    const store = getStore();
    const session = store.createSession();
    const anchor = store.appendMessage(session.id, 'user', 'before');
    const later = store.appendMessage(session.id, 'assistant', 'after');
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'captured a' }],
    });
    const workspace = getWorkspacePath(session.id);
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'changed a');

    const res = await rewindRequest(session.id, anchor.id, 'code');
    expect(res.status).toBe(200);
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('captured a');
  });
});
