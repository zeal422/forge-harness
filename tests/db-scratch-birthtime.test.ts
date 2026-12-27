import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getStore, HarnessStore, resetStoreForTests } from '@/lib/db';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
import { DELETE as deleteSessionRoute } from '@/app/api/sessions/[id]/route';
import { getWorkspacePath } from '@/lib/workspace';

let root: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-scratch-birth-')));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('ctime-fallback birth time', () => {
  it('permits resolve after a metadata change when birth time fell back to ctime', () => {
    process.env.HARNESS_WORKSPACES = root;
    const store = new HarnessStore(':memory:');
    try {
      // Simulate a fallback platform from the start: every stat under
      // the root reports birthtime == ctime (including probe files),
      // so genuine-birthtime probing resolves to the fallback branch
      // and is cached that way for this workspace.
      const original = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        const result = (original as (...args: unknown[]) => fs.BigIntStats)(target, ...rest);
        if (String(target).startsWith(root)) {
          return {
            ...result,
            isDirectory: () => result.isDirectory(),
            birthtimeNs: result.ctimeNs,
          } as fs.BigIntStats;
        }
        return result;
      }) as typeof fs.statSync);
      const originalFstat = fs.fstatSync;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: unknown, ...rest: unknown[]) => {
        const result = (originalFstat as (...args: unknown[]) => fs.BigIntStats)(fd, ...rest);
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          birthtimeNs: result.ctimeNs,
        } as fs.BigIntStats;
      }) as typeof fs.fstatSync);
      const session = store.createSession({});
      const workspace = getWorkspacePath(session.id);
      const touch = path.join(workspace, 'touch.tmp');
      fs.writeFileSync(touch, 'x');
      fs.unlinkSync(touch);
      const beforeTouch = fs.statSync(workspace, { bigint: true });
      // Simulate a legacy fallback recording: birth stored as the
      // folder's ctime after a first metadata change.
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare('UPDATE sessions SET scratch_workspace_birth_ns = ? WHERE id = ?').run(
        beforeTouch.ctimeNs.toString(),
        session.id,
      );
      fs.writeFileSync(touch, 'y');
      fs.unlinkSync(touch);
      // Dev/ino still match and birth time is a ctime fallback, so
      // resolution permits the unchanged folder.
      expect(resolveWorkspaceForSession(store, store.getSession(session.id)!)).toBe(workspace);
    } finally {
      vi.restoreAllMocks();
      store.close();
    }
  });
});

function deleteRequest(id: string): Promise<Response> {
  return deleteSessionRoute(
    new Request(`http://localhost/api/sessions/${id}`, { method: 'DELETE' }),
    { params: Promise.resolve({ id }) },
  );
}

describe('guarded DELETE ctime-fallback birth time', () => {
  it('deletes after a metadata change when birth time fell back to ctime', async () => {
    process.env.HARNESS_WORKSPACES = root;
    // Install the fallback mock before createSession: creation probes
    // and caches the device verdict, so mocking only at DELETE time
    // would leave a genuine verdict from creation in force. Every stat
    // under the root reports birthtime == ctime from the start, which
    // makes the probe a confirmed fallback in isolation and in-suite.
    const original = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const result = (original as (...args: unknown[]) => fs.BigIntStats)(target, ...rest);
      if (String(target).startsWith(root)) {
        return {
          ...result,
          isDirectory: () => result.isDirectory(),
          birthtimeNs: result.ctimeNs,
        } as fs.BigIntStats;
      }
      return result;
    }) as typeof fs.statSync);
    const originalFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: unknown, ...rest: unknown[]) => {
      const result = (originalFstat as (...args: unknown[]) => fs.BigIntStats)(fd, ...rest);
      return {
        ...result,
        isDirectory: () => result.isDirectory(),
        birthtimeNs: result.ctimeNs,
      } as fs.BigIntStats;
    }) as typeof fs.fstatSync);
    try {
      resetStoreForTests();
      const store = getStore();
      const session = store.createSession({ permissionMode: 'auto' });
      const workspace = getWorkspacePath(session.id);
      const beforeTouch = fs.statSync(workspace, { bigint: true });
      const db = (store as unknown as { db: DatabaseSync }).db;
      db.prepare('UPDATE sessions SET scratch_workspace_birth_ns = ? WHERE id = ?').run(
        beforeTouch.ctimeNs.toString(),
        session.id,
      );
      const touch = path.join(workspace, 'touch.tmp');
      fs.writeFileSync(touch, 'x');
      fs.unlinkSync(touch);
      const res = await deleteRequest(session.id);
      expect(res.status).toBe(200);
      expect(store.getSession(session.id)).toBeNull();
      expect(fs.existsSync(workspace)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      resetStoreForTests();
    }
  });
});
