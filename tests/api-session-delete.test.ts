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
});
