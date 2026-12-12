import { beforeEach, describe, expect, it } from 'vitest';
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
