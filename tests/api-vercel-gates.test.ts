import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@/lib/agent/session-compact', () => ({
  compactSessionHistory: async () => ({
    ok: true,
    reason: 'compacted',
    droppedMessages: 0,
    droppedToolCalls: 0,
    charsBefore: 1,
    charsAfter: 1,
    overBudget: false,
    maxChars: 160_000,
    summary: null,
    summarySource: 'model',
  }),
}));
import { POST as createSession } from '@/app/api/sessions/route';
import { POST as postMessage } from '@/app/api/sessions/[id]/messages/route';
import { POST as abortSession } from '@/app/api/sessions/[id]/abort/route';
import { POST as resolveApproval } from '@/app/api/approvals/route';
import { POST as answerQuestion } from '@/app/api/questions/route';
import { POST as importSession } from '@/app/api/sessions/import/route';
import { DELETE as deleteSessionRoute, PATCH as patchSession } from '@/app/api/sessions/[id]/route';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
import { POST as compactSession } from '@/app/api/sessions/[id]/compact/route';
import { GET as listPermissions, POST as createPermission } from '@/app/api/permissions/route';
import { POST as rewindSession } from '@/app/api/sessions/[id]/rewind/route';
import { canonicalPathKey, getWorkspacePath } from '@/lib/workspace';
import { isSessionRunning, reconcileStaleSessionRun } from '@/lib/agent/session-runner';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { getStore, resetStoreForTests } from '@/lib/db';
import type { SessionDetail } from '@/lib/types';

const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> = [];

function setEnv(overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>): void {
  if (saved.length === 0) {
    saved = KEYS.map((key) => ({ key, value: process.env[key], present: key in process.env }));
  }
  for (const key of KEYS) {
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
}

beforeEach(() => {
  resetStoreForTests();
});

afterEach(() => {
  for (const { key, value, present } of saved) {
    if (present) process.env[key] = value;
    else delete process.env[key];
  }
  saved = [];
  resetStoreForTests();
});

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function createViaRoute(body: Record<string, unknown>): Promise<Response> {
  return createSession(jsonRequest('http://localhost/api/sessions', body));
}

async function postToSession(sessionId: string, body: Record<string, unknown>): Promise<Response> {
  return postMessage(jsonRequest(`http://localhost/api/sessions/${sessionId}/messages`, body), {
    params: Promise.resolve({ id: sessionId }),
  });
}

async function cancelStream(res: Response, sessionId?: string): Promise<void> {
  const reader = res.body?.getReader();
  if (reader) {
    await reader.read().catch(() => undefined);
    await reader.cancel().catch(() => undefined);
  }
  // Detached runs keep going after consumer cancel: stop them explicitly
  // so no live run leaks into later tests.
  if (sessionId) {
    await abortSession(jsonRequest(`http://localhost/api/sessions/${sessionId}/abort`, {}), {
      params: Promise.resolve({ id: sessionId }),
    }).catch(() => undefined);
    for (let attempt = 0; attempt < 250 && isSessionRunning(sessionId); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(isSessionRunning(sessionId)).toBe(false);
  }
}

describe('Vercel auto-only creation gate', () => {
  it('forces auto at creation under the predicate, omitted or explicit', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const omitted = await createViaRoute({});
    expect(omitted.status).toBe(201);
    expect(((await omitted.json()) as { session: SessionDetail }).session.permissionMode).toBe(
      'auto',
    );

    const explicit = await createViaRoute({ permissionMode: 'default' });
    expect(explicit.status).toBe(201);
    expect(((await explicit.json()) as { session: SessionDetail }).session.permissionMode).toBe(
      'auto',
    );
  });

  it("keeps today's defaults without the predicate", async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const explicit = await createViaRoute({ permissionMode: 'default' });
    expect(((await explicit.json()) as { session: SessionDetail }).session.permissionMode).toBe(
      'default',
    );
  });

  it('redacts title and system prompt in the creation response', async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const secret = 'createsessionsecret99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const res = await createViaRoute({
        title: `plan ${secret}`,
        systemPrompt: `prompt ${secret}`,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { session: SessionDetail };
      expect(body.session.title).toBe('plan [redacted]');
      expect(body.session.systemPrompt).toBe('prompt [redacted]');
      expect(getStore().getSession(body.session.id)!.title).toContain(secret);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});

describe('Vercel run-start gate', () => {
  it('refuses a default-mode session under the predicate', async () => {
    const session = getStore().createSession({ permissionMode: 'default' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await postToSession(session.id, { content: 'hi' });
    expect(res.status).toBe(409);
    await expect(res.text()).resolves.toContain('auto permission mode');
  });

  it('refuses a default override on an auto session under the predicate', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await postToSession(session.id, { content: 'hi', permissionMode: 'default' });
    expect(res.status).toBe(409);
  });

  it('allows an auto override on a default session under the predicate', async () => {
    const session = getStore().createSession({ permissionMode: 'default' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await postToSession(session.id, { content: 'hi', permissionMode: 'auto' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-forge-boot-id')).toBeTruthy();
    await cancelStream(res, session.id);
  });

  it('proceeds without the predicate (control)', async () => {
    const session = getStore().createSession({ permissionMode: 'default' });
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await postToSession(session.id, { content: 'hi' });
    expect(res.status).toBe(200);
    await cancelStream(res, session.id);
  });
});

describe('Vercel steering conflict', () => {
  it('refuses a second run start when the stored status is running', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    getStore().updateSession(session.id, { status: 'running' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await postToSession(session.id, { content: 'steer' });
    expect(res.status).toBe(409);
    await expect(res.text()).resolves.toContain('another instance');
  });

  it('reconciles a stale persisted running status instead of refusing', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    getStore().updateSession(session.id, { status: 'running' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 301_000);
      setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
      const res = await postToSession(session.id, { content: 'after restart' });
      expect(res.status).toBe(200);
      await cancelStream(res, session.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reconcile when the observed record no longer matches', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    getStore().updateSession(session.id, { status: 'running' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const observed = {
      ...getStore().getSession(session.id)!,
      updatedAt: new Date(Date.now() - 301_000).toISOString(),
    };
    expect(reconcileStaleSessionRun(observed)).toBe(true);
    expect(getStore().getSession(session.id)!.status).toBe('running');
  });

  it('never reconciles a session with an active local run', () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const session = getStore().createSession({ permissionMode: 'auto' });
    const registry = getRunRegistry();
    registry.start(session.id, 'local-run');
    expect(getStore().claimSessionRun(session.id, {}, 'local-run')).toBe(true);
    try {
      const observed = getStore().getSession(session.id)!;
      expect(observed.status).toBe('running');
      expect(reconcileStaleSessionRun(observed)).toBe(true);
      expect(getStore().getSession(session.id)!.status).toBe('running');
    } finally {
      registry.finish(session.id, 'aborted');
      getStore().releaseSessionRun(session.id, 'local-run', 'idle');
    }
  });

  it('proceeds when the stored session is no longer running', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const observed = {
      ...session,
      status: 'running' as const,
      updatedAt: new Date(Date.now() - 301_000).toISOString(),
    };
    expect(reconcileStaleSessionRun(observed)).toBe(false);
  });

  it('starts a run locally for the same seeded status (control)', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    getStore().updateSession(session.id, { status: 'running' });
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await postToSession(session.id, { content: 'steer' });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.includes('run_completed')) break;
    }
    await reader.cancel().catch(() => undefined);
    expect(text).toContain('run_completed');
    expect(text).not.toContain('already active');
  });
});

describe('Vercel registry-miss wording', () => {
  it('names the other-instance possibility on abort under the predicate', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await abortSession(
      jsonRequest(`http://localhost/api/sessions/${session.id}/abort`, {}),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(res.status).toBe(409);
    await expect(res.text()).resolves.toContain('another instance');
  });

  it("keeps today's abort text without the predicate (control)", async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await abortSession(
      jsonRequest(`http://localhost/api/sessions/${session.id}/abort`, {}),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(res.status).toBe(409);
    await expect(res.text()).resolves.not.toContain('another instance');
  });

  it('names the other-instance possibility on approval and question misses', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const approval = await resolveApproval(
      jsonRequest('http://localhost/api/approvals', {
        sessionId: 'missing-session',
        callId: 'missing',
        interactionId: 'int-missing',
        decision: 'allow',
      }),
    );
    expect(approval.status).toBe(404);
    await expect(approval.text()).resolves.toContain('another instance');

    const question = await answerQuestion(
      jsonRequest('http://localhost/api/questions', {
        sessionId: 'missing-session',
        callId: 'missing',
        interactionId: 'int-missing',
        answer: 'x',
      }),
    );
    expect(question.status).toBe(404);
    await expect(question.text()).resolves.toContain('another instance');
  });

  it('proposes always-allow rules from original ruleArgs, not redacted args', async () => {
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-ws-'));
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = workspacesRoot;
    const registry = getRunRegistry();
    const session = getStore().createSession({ permissionMode: 'default' });
    try {
      registry.start(session.id, 'run-rule');
      const promise = registry.requestApproval(
        session.id,
        {
          callId: 'c-rule',
          interactionId: 'int-c-rule',
          toolCallInstanceId: 'inst-c-rule',
          tool: 'bash',
          args: { command: '[redacted] deploy prod' },
          ruleArgs: { command: 'hunter2secretvalue99 deploy prod' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const res = await resolveApproval(
        jsonRequest('http://localhost/api/approvals', {
          sessionId: session.id,
          callId: 'c-rule',
          interactionId: 'int-c-rule',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { savedRule: string | null; ruleSaved: boolean };
      expect(body.ruleSaved).toBe(true);
      expect(body.savedRule).toContain('[redacted] deploy prod*');
      expect(body.savedRule).not.toContain('hunter2secretvalue99');
      // Persistence keeps the original specifier so the rule still matches.
      const persisted = getStore().listPermissionRules(
        undefined,
        canonicalPathKey(path.join(workspacesRoot, session.id)),
      );
      expect(persisted.some((rule) => rule.pattern === 'hunter2secretvalue99 deploy prod*')).toBe(
        true,
      );
      await expect(promise).resolves.toEqual({ decision: 'allow' });
    } finally {
      registry.finish(session.id, 'completed');
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
      fs.rmSync(workspacesRoot, { recursive: true, force: true });
    }
  });

  it('returns no savedRule display when the redacted fetch args propose nothing', async () => {
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-approvals-ws-'));
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = workspacesRoot;
    const registry = getRunRegistry();
    const session = getStore().createSession({ permissionMode: 'default' });
    try {
      registry.start(session.id, 'run-rule-null');
      const promise = registry.requestApproval(
        session.id,
        {
          callId: 'c-rule-null',
          interactionId: 'int-c-rule-null',
          toolCallInstanceId: 'inst-c-rule-null',
          tool: 'fetch_url',
          args: { url: 'https://[redacted]/' },
          ruleArgs: { url: 'https://hunter2secretvalue99/' },
          reason: 'needs approval',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const res = await resolveApproval(
        jsonRequest('http://localhost/api/approvals', {
          sessionId: session.id,
          callId: 'c-rule-null',
          interactionId: 'int-c-rule-null',
          decision: 'allow',
          always: true,
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { savedRule: string | null; ruleSaved: boolean };
      expect(body.ruleSaved).toBe(true);
      expect(body.savedRule).toBeNull();
      const persisted = getStore().listPermissionRules(
        undefined,
        canonicalPathKey(path.join(workspacesRoot, session.id)),
      );
      expect(persisted.some((rule) => rule.pattern === 'domain:hunter2secretvalue99')).toBe(true);
      await expect(promise).resolves.toEqual({ decision: 'allow' });
    } finally {
      registry.finish(session.id, 'completed');
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
      fs.rmSync(workspacesRoot, { recursive: true, force: true });
    }
  });
});

describe('Vercel PATCH mode coercion', () => {
  it('coerces a PATCHed mode to auto under the predicate', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await patchSession(
      jsonRequest(`http://localhost/api/sessions/${session.id}`, { permissionMode: 'default' }),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: SessionDetail };
    expect(body.session.permissionMode).toBe('auto');
    expect(getStore().getSession(session.id)?.permissionMode).toBe('auto');
  });

  it('preserves PATCHed modes without the predicate (control)', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await patchSession(
      jsonRequest(`http://localhost/api/sessions/${session.id}`, { permissionMode: 'default' }),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: SessionDetail };
    expect(body.session.permissionMode).toBe('default');
  });

  it('stamps the boot id on compact success only under the predicate', async () => {
    const session = getStore().createSession({ permissionMode: 'auto' });
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const on = await compactSession(
      jsonRequest(`http://localhost/api/sessions/${session.id}/compact`, {}),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(on.status).toBe(200);
    const onBody = (await on.json()) as { ok: boolean; reason: string };
    expect(onBody).toMatchObject({ ok: true, reason: 'compacted' });
    expect(on.headers.get('x-forge-boot-id')).toBeTruthy();

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const off = await compactSession(
      jsonRequest(`http://localhost/api/sessions/${session.id}/compact`, {}),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(off.status).toBe(200);
    expect(off.headers.get('x-forge-boot-id')).toBeNull();
  });
});

describe('Vercel import force-auto', () => {
  function importPayload(permissionMode: string): Request {
    return jsonRequest('http://localhost/api/sessions/import', {
      format: 'forge-session',
      version: 1,
      session: { title: 'Imported', permissionMode, todos: [] },
      messages: [{ role: 'user', content: 'hello' }],
    });
  }

  it('stores auto under the predicate regardless of payload mode', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await importSession(importPayload('plan'));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { session: SessionDetail };
    expect(body.session.permissionMode).toBe('auto');
  });

  it('preserves the payload mode without the predicate (control)', async () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const res = await importSession(importPayload('plan'));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { session: SessionDetail };
    expect(body.session.permissionMode).toBe('plan');
  });
});

describe('session title whitespace', () => {
  it('trims titles on create and patch', async () => {
    const res = await createViaRoute({ title: '  padded title  ' });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { session: SessionDetail };
    expect(created.session.title).toBe('padded title');

    const patchRes = await patchSession(
      jsonRequest(`http://localhost/api/sessions/${created.session.id}`, {
        title: '  renamed  ',
      }),
      { params: Promise.resolve({ id: created.session.id }) },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { session: SessionDetail };
    expect(patched.session.title).toBe('renamed');
  });

  it('rejects whitespace-only titles on create and patch', async () => {
    expect((await createViaRoute({ title: '   ' })).status).toBe(400);
    const session = getStore().createSession();
    const res = await patchSession(
      jsonRequest(`http://localhost/api/sessions/${session.id}`, { title: '   ' }),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(res.status).toBe(400);
    expect(getStore().getSession(session.id)?.title).toBe(session.title);
  });
});

describe('permission rule display redaction', () => {
  it('redacts credential-bearing patterns in GET and POST responses only', async () => {
    const secret = 'permsecretvalue123';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const created = await createPermission(
        jsonRequest('http://localhost/api/permissions', {
          tool: 'bash',
          pattern: `${secret} deploy prod*`,
          effect: 'allow',
        }),
      );
      expect(created.status).toBe(201);
      const createdBody = (await created.json()) as { rule: { pattern: string } };
      expect(createdBody.rule.pattern).not.toContain(secret);
      expect(
        getStore()
          .listPermissionRules()
          .some((rule) => rule.pattern === `${secret} deploy prod*`),
      ).toBe(true);

      const listed = await listPermissions(
        new Request('http://localhost/api/permissions', { method: 'GET' }),
      );
      expect(listed.status).toBe(200);
      const listedBody = (await listed.json()) as {
        rules: Array<{ pattern: string; raw: string | null }>;
      };
      expect(listedBody.rules.some((rule) => rule.pattern === `${secret} deploy prod*`)).toBe(
        false,
      );
      expect(listedBody.rules.every((rule) => !(rule.raw ?? '').includes(secret))).toBe(true);
      expect(
        getStore()
          .listPermissionRules()
          .some((rule) => rule.pattern === `${secret} deploy prod*`),
      ).toBe(true);

      // Rotation: the credential leaves configuration, but the pattern
      // display must stay masked in both pattern and raw.
      delete process.env.FORGE_ACCESS_TOKEN;
      const rotated = await listPermissions(
        new Request('http://localhost/api/permissions', { method: 'GET' }),
      );
      const rotatedBody = (await rotated.json()) as {
        rules: Array<{ pattern: string; raw: string | null }>;
      };
      expect(rotatedBody.rules.some((rule) => rule.pattern.includes(secret))).toBe(false);
      expect(rotatedBody.rules.every((rule) => !(rule.raw ?? '').includes(secret))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});

describe('code rewind with a deleted workspace root', () => {
  it('restores captured root-level files after the workspace root is deleted', async () => {
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rewind-ws-'));
    const previousWorkspaces = process.env.HARNESS_WORKSPACES;
    process.env.HARNESS_WORKSPACES = workspacesRoot;
    try {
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
      fs.rmSync(workspace, { recursive: true, force: true });
      expect(fs.existsSync(workspace)).toBe(false);

      const res = await rewindSession(
        jsonRequest(`http://localhost/api/sessions/${session.id}/rewind`, {
          messageId: anchor.id,
          mode: 'code',
        }),
        { params: Promise.resolve({ id: session.id }) },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { restoredFiles: number; skippedPaths: string[] };
      expect(body.restoredFiles).toBe(1);
      expect(body.skippedPaths).toEqual([]);
      expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('captured a');
      // Recovery transitioned the recorded identity to the recreated
      // folder: resolution succeeds again and deletion completes normally.
      expect(resolveWorkspaceForSession(store, store.getSession(session.id)!)).toBe(workspace);
      const del = await deleteSessionRoute(
        new Request(`http://localhost/api/sessions/${session.id}`, { method: 'DELETE' }),
        { params: Promise.resolve({ id: session.id }) },
      );
      expect(del.status).toBe(200);
      expect(store.getSession(session.id)).toBeNull();
      expect(fs.existsSync(workspace)).toBe(false);
    } finally {
      if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
      else process.env.HARNESS_WORKSPACES = previousWorkspaces;
      fs.rmSync(workspacesRoot, { recursive: true, force: true });
    }
  });
});
