import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DELETE as deleteSessionRoute } from '@/app/api/sessions/[id]/route';
import { getStore, resetStoreForTests } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';

let workspacesRoot: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  resetStoreForTests();
  workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-claimed-'));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
  process.env.HARNESS_WORKSPACES = workspacesRoot;
});

afterEach(() => {
  resetStoreForTests();
  vi.restoreAllMocks();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(workspacesRoot, { recursive: true, force: true });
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
    { params: Promise.resolve({ id }) },
  );
}

describe('guarded DELETE claimed removal', () => {
  it('rolls back the claim when post-rename verification fails', async () => {
    const { session, workspace, file } = seedWithWorkspace();
    const store = getStore();
    store.setWorkspaceTrust(workspace, false);
    const originalStatSync = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-delete-')) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return (originalStatSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.statSync);
    let res: Response;
    try {
      res = await deleteRequest(session.id);
    } finally {
      vi.restoreAllMocks();
    }

    expect(res.status).toBe(500);
    expect(store.getSession(session.id)).not.toBeNull();
    expect(fs.existsSync(file)).toBe(true);
    expect(store.isWorkspaceTrusted(workspace)).toBe(false);
    expect(
      fs.readdirSync(path.dirname(workspace)).filter((name) => name.startsWith('.forge-delete-')),
    ).toEqual([]);

    const retry = await deleteRequest(session.id);
    expect(retry.status).toBe(200);
    expect(fs.existsSync(workspace)).toBe(false);
    expect(store.getSession(session.id)).toBeNull();
  });

  it('recovers a stranded claimed folder on the next delete attempt', async () => {
    const { session, workspace } = seedWithWorkspace();
    const store = getStore();
    store.setWorkspaceTrust(workspace, false);
    const originalStatSync = fs.statSync;
    const originalRenameSync = fs.renameSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-delete-')) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return (originalStatSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.statSync);
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, ...rest: unknown[]) => {
      if (String(from).includes('.forge-delete-')) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return (originalRenameSync as (...args: unknown[]) => unknown)(from, ...rest);
    }) as typeof fs.renameSync);
    let first: Response;
    try {
      first = await deleteRequest(session.id);
    } finally {
      vi.restoreAllMocks();
    }

    expect(first.status).toBe(500);
    expect(store.getSession(session.id)).not.toBeNull();
    expect(store.isWorkspaceTrusted(workspace)).toBe(false);
    expect(fs.existsSync(workspace)).toBe(false);
    const strandedParents = fs
      .readdirSync(path.dirname(workspace))
      .filter((name) => name.startsWith('.forge-delete-'));
    expect(strandedParents).toHaveLength(1);

    const retry = await deleteRequest(session.id);
    expect(retry.status).toBe(200);
    expect(store.getSession(session.id)).toBeNull();
    expect(fs.existsSync(workspace)).toBe(false);
    expect(
      fs.readdirSync(path.dirname(workspace)).filter((name) => name.startsWith('.forge-delete-')),
    ).toEqual([]);
    expect(store.isWorkspaceTrusted(workspace)).toBe(true);
  });

  it('fails closed when a stranded claimed entry cannot be verified', async () => {
    const { session, workspace, file } = seedWithWorkspace();
    const store = getStore();
    store.setWorkspaceTrust(workspace, false);
    const originalStatSync = fs.statSync;
    const originalRenameSync = fs.renameSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-delete-')) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return (originalStatSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.statSync);
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, ...rest: unknown[]) => {
      if (String(from).includes('.forge-delete-')) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return (originalRenameSync as (...args: unknown[]) => unknown)(from, ...rest);
    }) as typeof fs.renameSync);
    let first: Response;
    try {
      first = await deleteRequest(session.id);
    } finally {
      vi.restoreAllMocks();
    }
    expect(first.status).toBe(500);
    const parent = path.dirname(workspace);
    const strandedEntry = fs.readdirSync(parent).find((name) => name.startsWith('.forge-delete-'))!;
    const strandedMarker = path.join(parent, strandedEntry, path.basename(workspace), 'keep.txt');
    expect(fs.existsSync(strandedMarker)).toBe(true);
    void file;

    // The claimed entry cannot be verified (EACCES): fail closed, keep all.
    const originalLstatSync = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target).includes('.forge-delete-')) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return (originalLstatSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.lstatSync);
    let second: Response;
    try {
      second = await deleteRequest(session.id);
    } finally {
      vi.restoreAllMocks();
    }
    expect(second.status).toBe(409);
    expect(store.getSession(session.id)).not.toBeNull();
    expect(store.isWorkspaceTrusted(workspace)).toBe(false);
    expect(fs.existsSync(strandedMarker)).toBe(true);

    const retry = await deleteRequest(session.id);
    expect(retry.status).toBe(200);
    expect(store.getSession(session.id)).toBeNull();
    expect(fs.existsSync(workspace)).toBe(false);
    expect(fs.readdirSync(parent).filter((name) => name.startsWith('.forge-delete-'))).toEqual([]);
    expect(store.isWorkspaceTrusted(workspace)).toBe(true);
  });
});
