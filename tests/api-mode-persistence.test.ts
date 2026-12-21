import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PATCH as patchSession } from '@/app/api/sessions/[id]/route';
import { startSessionRun, isSessionRunning } from '@/lib/agent/session-runner';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { getStore, resetStoreForTests } from '@/lib/db';
import type { LLMClient } from '@/lib/agent/types';

function patch(id: string, body: Record<string, unknown>): Promise<Response> {
  return patchSession(
    new Request(`http://localhost/api/sessions/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
let savedEnv: Array<{ key: string; value: string | undefined; present: boolean }> = [];

function setEnv(overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>) {
  if (savedEnv.length === 0) {
    savedEnv = KEYS.map((key) => ({
      key,
      value: process.env[key],
      present: key in process.env,
    }));
  }
  for (const key of KEYS) {
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
}

beforeEach(() => {
  resetStoreForTests();
  setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
});

afterEach(() => {
  for (const { key, value, present } of savedEnv) {
    if (present) process.env[key] = value;
    else delete process.env[key];
  }
  savedEnv = [];
  resetStoreForTests();
});

describe('PATCH mode persistence and active-run guard', () => {
  it('persists an idle explicit mode PATCH to the store', async () => {
    const session = getStore().createSession({ permissionMode: 'default' });
    const res = await patch(session.id, { permissionMode: 'plan' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { permissionMode: string } };
    expect(body.session.permissionMode).toBe('plan');
    expect(getStore().getSession(session.id)?.permissionMode).toBe('plan');
  });

  it('rejects explicit mode PATCHes with 409 while a run is active', async () => {
    const session = getStore().createSession({ permissionMode: 'default' });
    const registry = getRunRegistry();
    registry.start(session.id, 'run-1');
    try {
      const before = getStore().getSession(session.id)!;
      const res = await patch(session.id, { permissionMode: 'plan', title: 'Nope' });
      expect(res.status).toBe(409);
      const after = getStore().getSession(session.id)!;
      expect(after.permissionMode).toBe('default');
      expect(after.title).toBe(before.title);
      expect(after.updatedAt).toBe(before.updatedAt);
    } finally {
      registry.finish(session.id, 'completed');
    }
  });

  it('does not reject title-only PATCHes under Vercel coercion while running', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const session = getStore().createSession({ permissionMode: 'auto' });
    const registry = getRunRegistry();
    registry.start(session.id, 'run-1');
    try {
      const res = await patch(session.id, { title: 'Still fine' });
      expect(res.status).toBe(200);
      const stored = getStore().getSession(session.id)!;
      expect(stored.title).toBe('Still fine');
      expect(stored.permissionMode).toBe('auto');
    } finally {
      registry.finish(session.id, 'completed');
    }
  });
});

describe('run-start claim effective mode', () => {
  function scriptedClient(onStream?: () => void): LLMClient {
    return {
      stream: async function* () {
        onStream?.();
        yield { type: 'text', delta: 'done' } as const;
        yield {
          type: 'usage',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        } as const;
        yield { type: 'finish', reason: 'stop' } as const;
      },
    };
  }

  it('claims and executes the stored mode when the POST omits permissionMode', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mode-'));
    const dataDir = path.join(workspace, '.data');
    try {
      const session = getStore().createSession({ permissionMode: 'plan' });
      let modeAtStream: string | undefined;
      const result = await startSessionRun({
        sessionId: session.id,
        prompt: 'hello',
        emit: () => undefined,
        workspace,
        dataDir,
        llmFactory: async () =>
          scriptedClient(() => {
            modeAtStream = getStore().getSession(session.id)?.permissionMode;
          }),
      });
      expect(result.status).toBe('completed');
      expect(modeAtStream).toBe('plan');
      expect(getStore().getSession(session.id)?.permissionMode).toBe('plan');
      expect(isSessionRunning(session.id)).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('explicit run-start mode overrides the stored mode in the claim', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mode-'));
    const dataDir = path.join(workspace, '.data');
    try {
      const session = getStore().createSession({ permissionMode: 'plan' });
      let modeAtStream: string | undefined;
      const result = await startSessionRun({
        sessionId: session.id,
        prompt: 'hello',
        permissionMode: 'auto',
        emit: () => undefined,
        workspace,
        dataDir,
        llmFactory: async () =>
          scriptedClient(() => {
            modeAtStream = getStore().getSession(session.id)?.permissionMode;
          }),
      });
      expect(result.status).toBe('completed');
      expect(modeAtStream).toBe('auto');
      expect(getStore().getSession(session.id)?.permissionMode).toBe('auto');
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
