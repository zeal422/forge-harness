import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as exportSession } from '@/app/api/sessions/[id]/export/route';
import { POST as importSession } from '@/app/api/sessions/import/route';
import { getStore, resetStoreForTests } from '@/lib/db';

function exportRequest(id: string): Request {
  return new Request(`http://localhost/api/sessions/${id}/export?format=json`);
}

function importRequest(payload: unknown): Request {
  return new Request('http://localhost/api/sessions/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  resetStoreForTests();
});

describe('session export and import round-trip', () => {
  it('restores messages, tool calls, diffs and todos from a JSON export', async () => {
    const store = getStore();
    const source = store.createSession({
      title: 'Round trip source',
      model: 'glm-4.6',
      permissionMode: 'plan',
      systemPrompt: 'Keep answers short.',
    });
    store.appendMessage(source.id, 'user', 'Add a health endpoint.');
    const reply = store.appendMessage(source.id, 'assistant', 'Adding it now.', {
      model: 'glm-4.6',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    const call = store.addToolCall({
      sessionId: source.id,
      messageId: reply.id,
      tool: 'edit_file',
      args: { path: 'app/api/health/route.ts' },
      status: 'success',
    });
    store.updateToolCall(call.id, {
      status: 'success',
      result: 'health route updated',
      data: { diff: '+ gate: Boolean(process.env.FORGE_ACCESS_TOKEN)' },
      durationMs: 25,
    });
    store.setTodos(source.id, [
      { id: 'todo-1', content: 'Export the session', status: 'completed' },
      { id: 'todo-2', content: 'Import it again', status: 'in_progress' },
    ]);

    const exported = await exportSession(exportRequest(source.id), {
      params: Promise.resolve({ id: source.id }),
    });
    expect(exported.status).toBe(200);
    const payload = (await exported.json()) as Record<string, unknown>;

    const imported = await importSession(importRequest(payload));
    expect(imported.status).toBe(201);
    const body = (await imported.json()) as {
      ok: boolean;
      session: ReturnType<typeof store.getSession>;
    };
    expect(body.ok).toBe(true);
    const restored = body.session!;

    // Same conversation, new identity.
    expect(restored.id).not.toBe(source.id);
    expect(restored.title).toBe('Round trip source');
    expect(restored.model).toBe('glm-4.6');
    expect(restored.permissionMode).toBe('plan');
    expect(restored.systemPrompt).toBe('Keep answers short.');
    expect(restored.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(restored.messages.map((message) => message.content)).toEqual([
      'Add a health endpoint.',
      'Adding it now.',
    ]);
    expect(restored.messages[1]!.meta.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
    const restoredCall = restored.messages[1]!.toolCalls[0]!;
    expect(restoredCall.tool).toBe('edit_file');
    expect(restoredCall.status).toBe('success');
    expect(restoredCall.result).toBe('health route updated');
    expect(restoredCall.data).toEqual({ diff: '+ gate: Boolean(process.env.FORGE_ACCESS_TOKEN)' });
    expect(restoredCall.durationMs).toBe(25);
    expect(restored.todos.map((todo) => [todo.content, todo.status])).toEqual([
      ['Export the session', 'completed'],
      ['Import it again', 'in_progress'],
    ]);
  });

  it('rejects malformed payloads before writing anything', async () => {
    const store = getStore();
    const before = store.listSessions().length;

    const badFormat = await importSession(importRequest({ format: 'other', version: 1 }));
    expect(badFormat.status).toBe(400);

    const badTool = await importSession(
      importRequest({
        format: 'forge-session',
        version: 1,
        session: { title: 'Nope' },
        messages: [{ role: 'assistant', content: 'x', toolCalls: [{ tool: 'rm_rf' }] }],
      }),
    );
    expect(badTool.status).toBe(400);
    expect(await badTool.json()).toMatchObject({ error: expect.stringContaining('Unknown tool') });

    const badRole = await importSession(
      importRequest({
        format: 'forge-session',
        version: 1,
        session: {},
        messages: [{ role: 'wizard', content: 'x' }],
      }),
    );
    expect(badRole.status).toBe(400);

    expect(store.listSessions().length).toBe(before);
  });

  it('accepts an import while an auth token gate is configured', async () => {
    // The route itself is origin-checked; the proxy gate sits in front of it
    // in production. Here we only prove the happy path with a token present.
    process.env.FORGE_ACCESS_TOKEN = 'gate-token';
    try {
      const response = await importSession(
        importRequest({
          format: 'forge-session',
          version: 1,
          session: { title: 'Gated import' },
          messages: [{ role: 'user', content: 'hello' }],
        }),
      );
      expect(response.status).toBe(201);
    } finally {
      delete process.env.FORGE_ACCESS_TOKEN;
    }
  });
});

describe('import deployment body limits and metadata slices', () => {
  const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
  let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> =
    [];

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

  afterEach(() => {
    for (const { key, value, present } of saved) {
      if (present) process.env[key] = value;
      else delete process.env[key];
    }
    saved = [];
  });

  function paddedBody(totalBytes: number): string {
    const base = JSON.stringify({ format: 'forge-session', version: 1, padding: '' });
    return JSON.stringify({
      format: 'forge-session',
      version: 1,
      padding: 'y'.repeat(totalBytes - base.length),
    });
  }

  it('returns 413 under the predicate and the existing 400 locally for a 5 MB body', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const hosted = await importSession(
      new Request('http://localhost/api/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: paddedBody(5_000_000),
      }),
    );
    expect(hosted.status).toBe(413);
    await expect(hosted.text()).resolves.toContain('4 MB');

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const local = await importSession(
      new Request('http://localhost/api/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: paddedBody(5_000_000),
      }),
    );
    expect(local.status).toBe(400);
  });

  it('keeps the full import response within budget including the wrapper', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const todos = Array.from({ length: 1_900 }, (_, i) => ({
      id: `todo-${i}`,
      content: 't'.repeat(2_000),
      status: 'pending',
    }));
    const payload = {
      format: 'forge-session',
      version: 1,
      session: { title: 'Sized', permissionMode: 'auto', todos },
      messages: [{ role: 'user', content: 'hello' }],
    };
    const body = JSON.stringify(payload);
    expect(new TextEncoder().encode(body).length).toBeLessThan(4_000_000);
    const res = await importSession(importRequest(payload));
    expect(res.status).toBe(201);
    expect(new TextEncoder().encode(await res.text()).length).toBeLessThanOrEqual(4_000_000);
  });

  it('slices over-long metadata only under the predicate', async () => {
    const payload = {
      format: 'forge-session',
      version: 1,
      session: {
        title: 'Slice check',
        model: 'm'.repeat(200),
        providerId: 'p'.repeat(100),
        permissionMode: 'default',
        systemPrompt: 's'.repeat(25_000),
        todos: [],
      },
      messages: [{ role: 'user', content: 'hello' }],
    };

    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const hosted = await importSession(importRequest(payload));
    expect(hosted.status).toBe(201);
    const hostedBody = (await hosted.json()) as {
      session: { model: string; providerId: string; systemPrompt: string | null };
    };
    expect(hostedBody.session.model).toHaveLength(120);
    expect(hostedBody.session.providerId).toHaveLength(60);
    expect(hostedBody.session.systemPrompt).toHaveLength(20_000);

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const local = await importSession(importRequest(payload));
    expect(local.status).toBe(201);
    const localBody = (await local.json()) as {
      session: { model: string; providerId: string; systemPrompt: string | null };
    };
    expect(localBody.session.model).toHaveLength(200);
    expect(localBody.session.providerId).toHaveLength(100);
    expect(localBody.session.systemPrompt).toHaveLength(25_000);
  });
});
