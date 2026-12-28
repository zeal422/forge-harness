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
      model: 'glm-5.4',
      permissionMode: 'plan',
      systemPrompt: 'Keep answers short.',
    });
    store.appendMessage(source.id, 'user', 'Add a health endpoint.');
    const reply = store.appendMessage(source.id, 'assistant', 'Adding it now.', {
      model: 'glm-5.4',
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
    expect(restored.model).toBe('glm-5.4');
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

  it('normalizes in-flight tool statuses to interrupted on import', async () => {
    const statuses = [
      'running',
      'awaiting_approval',
      'waiting',
      'success',
      'error',
      'denied',
      'interrupted',
    ] as const;
    const imported = await importSession(
      importRequest({
        format: 'forge-session',
        version: 1,
        session: { title: 'In-flight import', model: 'glm-5.4', providerId: 'zai' },
        messages: [
          { role: 'user', content: 'run the tools' },
          {
            role: 'assistant',
            content: 'running tools',
            toolCalls: statuses.map((status) => ({
              tool: 'bash',
              args: { command: 'echo x' },
              status,
              result: 'done',
            })),
          },
        ],
        todos: [],
      }),
    );
    expect(imported.status).toBe(201);
    const body = (await imported.json()) as {
      session: ReturnType<ReturnType<typeof getStore>['getSession']>;
    };
    const restored = body.session!;
    expect(restored.status).toBe('idle');
    expect(restored.messages[1]!.toolCalls.map((call) => call.status)).toEqual([
      'interrupted',
      'interrupted',
      'interrupted',
      'success',
      'error',
      'denied',
      'interrupted',
    ]);
  });

  it('imports a v0.2.2 payload lacking identity fields with fresh instance ids', async () => {
    const imported = await importSession(
      importRequest({
        format: 'forge-session',
        version: 1,
        session: { title: 'Legacy payload' },
        messages: [
          { role: 'user', content: 'hello', meta: {}, toolCalls: [] },
          {
            role: 'assistant',
            content: 'done',
            meta: {},
            toolCalls: [
              {
                tool: 'bash',
                args: { command: 'ls' },
                status: 'success',
                result: 'ok',
                data: null,
                durationMs: 3,
              },
            ],
          },
        ],
      }),
    );
    expect(imported.status).toBe(201);
    const body = (await imported.json()) as {
      session: {
        messages: Array<{ toolCalls: Array<{ id: string; toolCallInstanceId: string }> }>;
      };
    };
    const call = body.session.messages[1]!.toolCalls[0]!;
    expect(call.toolCallInstanceId).toBe(call.id);
    expect(call.toolCallInstanceId).toBeTruthy();
    expect(JSON.stringify(body.session)).not.toContain('interactionId');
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

  it('slices over-long metadata on both deployments', async () => {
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
    // The sliced provider id names no preset, so it falls back to the default.
    expect(hostedBody.session.providerId).toBe('openai');
    expect(hostedBody.session.systemPrompt).toHaveLength(20_000);

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const local = await importSession(importRequest(payload));
    expect(local.status).toBe(201);
    const localBody = (await local.json()) as {
      session: { model: string; providerId: string; systemPrompt: string | null };
    };
    expect(localBody.session.model).toHaveLength(120);
    expect(localBody.session.providerId).toBe('openai');
    expect(localBody.session.systemPrompt).toHaveLength(20_000);
  });

  it('falls back to the default provider for an unknown imported providerId', async () => {
    const payload = {
      format: 'forge-session',
      version: 1,
      session: { title: 'Unknown provider', providerId: 'no-such-provider' },
      messages: [{ role: 'user', content: 'hello' }],
    };
    const res = await importSession(importRequest(payload));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { session: { providerId: string } };
    expect(body.session.providerId).toBe('openai');
  });

  it('rejects over-cap content, result, data, and todo fields with 413 and writes nothing', async () => {
    const base = { format: 'forge-session', version: 1, session: { title: 'Caps' } };
    const before = getStore().listSessions().length;
    const over = (messages: unknown[], todos?: unknown) =>
      importSession(importRequest({ ...base, session: { title: 'Caps', todos }, messages }));

    expect((await over([{ role: 'user', content: 'x'.repeat(200_001) }])).status).toBe(413);
    expect(
      (
        await over([
          {
            role: 'assistant',
            content: 'ok',
            toolCalls: [{ tool: 'bash', status: 'success', result: 'r'.repeat(200_001) }],
          },
        ])
      ).status,
    ).toBe(413);
    expect(
      (
        await over([
          {
            role: 'assistant',
            content: 'ok',
            toolCalls: [{ tool: 'bash', status: 'success', data: { blob: 'd'.repeat(200_001) } }],
          },
        ])
      ).status,
    ).toBe(413);
    expect(
      (
        await over(
          [{ role: 'user', content: 'ok' }],
          [{ id: 't1', content: 't'.repeat(4_001), status: 'pending' }],
        )
      ).status,
    ).toBe(413);
    expect(getStore().listSessions().length).toBe(before);
  });

  it('caps imported user and system content at the live 100k prompt limit', async () => {
    const base = { format: 'forge-session', version: 1, session: { title: 'Prompt cap' } };
    const user = await importSession(
      importRequest({ ...base, messages: [{ role: 'user', content: 'u'.repeat(150_000) }] }),
    );
    expect(user.status).toBe(413);
    const system = await importSession(
      importRequest({ ...base, messages: [{ role: 'system', content: 's'.repeat(150_000) }] }),
    );
    expect(system.status).toBe(413);
    const atLimit = await importSession(
      importRequest({ ...base, messages: [{ role: 'user', content: 'u'.repeat(100_000) }] }),
    );
    expect(atLimit.status).toBe(201);
  });

  it('rejects meta image sets over the cumulative live body budget', async () => {
    const image = { mediaType: 'image/png', data: 'A'.repeat(3_500_000) };
    const payload = {
      format: 'forge-session',
      version: 1,
      session: { title: 'Too many pixels' },
      messages: [
        {
          role: 'user',
          content: 'images',
          meta: { images: [image, image, image, image] },
        },
      ],
    };
    const res = await importSession(importRequest(payload));
    expect(res.status).toBe(413);
  });

  it('allows long assistant replies up to the higher assistant cap', async () => {
    const payload = {
      format: 'forge-session',
      version: 1,
      session: { title: 'Long reply' },
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'a'.repeat(250_000) },
      ],
    };
    const ok = await importSession(importRequest(payload));
    expect(ok.status).toBe(201);

    const over = await importSession(
      importRequest({
        ...payload,
        messages: [{ role: 'assistant', content: 'a'.repeat(1_000_001) }],
      }),
    );
    expect(over.status).toBe(413);
  });

  it('rejects oversized tool args with 413', async () => {
    const payload = {
      format: 'forge-session',
      version: 1,
      session: { title: 'Big args' },
      messages: [
        {
          role: 'assistant',
          content: 'ok',
          toolCalls: [
            { tool: 'write_file', status: 'success', args: { blob: 'a'.repeat(4_000_001) } },
          ],
        },
      ],
    };
    const res = await importSession(importRequest(payload));
    expect(res.status).toBe(413);
  });

  it('sanitizes message meta instead of storing it verbatim', async () => {
    const payload = {
      format: 'forge-session',
      version: 1,
      session: { title: 'Meta check' },
      messages: [
        {
          role: 'user',
          content: 'with images',
          meta: {
            model: 'test-model',
            durationMs: 42,
            usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5, bogus: 9 },
            unknownBlob: 'z'.repeat(500_000),
            images: [{ mediaType: 'image/png', data: 'aGVsbG8td29ybGQtdGVzdA==' }],
          },
        },
      ],
    };
    const res = await importSession(importRequest(payload));
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      session: { messages: Array<{ meta: Record<string, unknown> }> };
    };
    const meta = body.session.messages[0]!.meta;
    expect(meta.model).toBe('test-model');
    expect(meta.durationMs).toBe(42);
    expect(meta.usage).toEqual({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    expect(meta.unknownBlob).toBeUndefined();
    expect(meta.images).toEqual([{ mediaType: 'image/png', data: 'aGVsbG8td29ybGQtdGVzdA==' }]);
    expect(JSON.stringify(body).length).toBeLessThan(100_000);
  });

  it('rejects invalid meta images and over-long meta errors', async () => {
    const base = { format: 'forge-session', version: 1, session: { title: 'Meta bad' } };
    const badImage = await importSession(
      importRequest({
        ...base,
        messages: [
          {
            role: 'user',
            content: 'x',
            meta: { images: [{ mediaType: 'application/x-msdownload', data: 'aGVsbG8=' }] },
          },
        ],
      }),
    );
    expect(badImage.status).toBe(400);

    const longError = await importSession(
      importRequest({
        ...base,
        messages: [{ role: 'assistant', content: 'x', meta: { error: 'e'.repeat(200_001) } }],
      }),
    );
    expect(longError.status).toBe(413);
  });
});
