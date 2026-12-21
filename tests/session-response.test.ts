import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as getSessionRoute, PATCH as patchSession } from '@/app/api/sessions/[id]/route';
import { GET as listSessions } from '@/app/api/sessions/route';
import { GET as exportSession } from '@/app/api/sessions/[id]/export/route';
import { getStore, resetStoreForTests } from '@/lib/db';
import { SESSION_RESPONSE_BUDGET_BYTES } from '@/lib/session-response';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { contextSummaryContent } from '@/lib/agent/compaction';
import { executeToolCall } from '@/lib/agent/tool-execution';
import { getPendingInteractions } from '@/lib/agent/session-runner';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { getTool } from '@/lib/tools/registry';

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

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function seedOversizedSession(): string {
  const store = getStore();
  const session = store.createSession({ title: 'Big', model: 'test-model' });
  store.appendMessage(session.id, 'user', 'first', {
    images: [{ mediaType: 'image/png', data: 'a'.repeat(3_500_000) }],
  });
  const reply = store.appendMessage(session.id, 'assistant', 'working');
  store.addToolCall({
    sessionId: session.id,
    messageId: reply.id,
    tool: 'write_file',
    args: { path: 'big.txt', content: 'x'.repeat(2_000_000) },
    status: 'success',
  });
  store.appendMessage(session.id, 'assistant', 'final-marker');
  return session.id;
}

async function getDetail(sessionId: string): Promise<Response> {
  return getSessionRoute(new Request(`http://localhost/api/sessions/${sessionId}`), {
    params: Promise.resolve({ id: sessionId }),
  });
}

describe('session response budget', () => {
  it('keeps an under-budget detail byte-identical under the predicate', async () => {
    const store = getStore();
    const session = store.createSession({ title: 'Small' });
    store.appendMessage(session.id, 'assistant', 'm'.repeat(10_000), {
      images: [{ mediaType: 'image/png', data: 'aGVsbG8=' }],
    });

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const offText = await (await getDetail(session.id)).text();

    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const onText = await (await getDetail(session.id)).text();
    expect(onText).toBe(offText);
  });

  it('trims an oversized detail to budget under the predicate only', async () => {
    const sessionId = seedOversizedSession();

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const offText = await (await getDetail(sessionId)).text();
    expect(byteLength(offText)).toBeGreaterThan(4_000_000);

    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const onRes = await getDetail(sessionId);
    expect(onRes.status).toBe(200);
    const onText = await onRes.text();
    expect(byteLength(onText)).toBeLessThanOrEqual(4_000_000);
    const parsed = JSON.parse(onText) as { session: { messages: Array<{ content: string }> } };
    expect(parsed.session.messages.some((m) => m.content === 'final-marker')).toBe(true);
  });

  it('trims an oversized PATCH response under the predicate', async () => {
    const sessionId = seedOversizedSession();
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await patchSession(
      new Request(`http://localhost/api/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Renamed' }),
      }),
      { params: Promise.resolve({ id: sessionId }) },
    );
    expect(res.status).toBe(200);
    expect(byteLength(await res.text())).toBeLessThanOrEqual(4_000_000);
  });

  it('trims an oversized session list under the predicate only', async () => {
    const store = getStore();
    for (let i = 0; i < 3; i += 1) {
      store.createSession({ title: `S${i}`, model: 'm'.repeat(2_000_000) });
    }

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const offText = await (await listSessions()).text();
    expect(byteLength(offText)).toBeGreaterThan(4_000_000);

    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const onText = await (await listSessions()).text();
    expect(byteLength(onText)).toBeLessThanOrEqual(4_000_000);
    const parsed = JSON.parse(onText) as { sessions: Array<{ title: string }> };
    expect(parsed.sessions.length).toBeGreaterThan(0);
  });
});

describe('export streaming under the predicate', () => {
  it('streams the markdown export in more than one chunk with identical bytes', async () => {
    const sessionId = seedOversizedSession();
    const ctx = { params: Promise.resolve({ id: sessionId }) };

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const offRes = await exportSession(
      new Request(`http://localhost/api/sessions/${sessionId}/export`),
      ctx,
    );
    expect(offRes.headers.get('content-type')).toContain('text/markdown');
    expect(offRes.headers.get('content-disposition')).toContain('.md');
    expect(offRes.headers.get('x-forge-boot-id')).toBeNull();
    const offText = await offRes.text();

    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const onRes = await exportSession(
      new Request(`http://localhost/api/sessions/${sessionId}/export`),
      ctx,
    );
    expect(onRes.status).toBe(200);
    expect(onRes.headers.get('content-type')).toContain('text/markdown');
    expect(onRes.headers.get('content-disposition')).toContain('.md');
    expect(onRes.headers.get('x-forge-boot-id')).toBeTruthy();
    const reader = onRes.body!.getReader();
    const decoder = new TextDecoder();
    let chunks = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks += 1;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    expect(chunks).toBeGreaterThan(1);
    expect(text).toBe(offText);
  });

  it('streams non-BMP content across chunk boundaries byte-identically', async () => {
    const store = getStore();
    const session = store.createSession({ title: 'Emoji export' });
    // The 1-byte prefix puts a 65,536-byte chunk boundary inside an emoji.
    store.appendMessage(session.id, 'user', `a${'😀'.repeat(50_000)}ENDMARKER`);
    const ctx = { params: Promise.resolve({ id: session.id }) };

    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const offRes = await exportSession(
      new Request(`http://localhost/api/sessions/${session.id}/export`),
      ctx,
    );
    const offText = await offRes.text();

    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const onRes = await exportSession(
      new Request(`http://localhost/api/sessions/${session.id}/export`),
      ctx,
    );
    expect(onRes.status).toBe(200);
    expect(onRes.headers.get('x-forge-boot-id')).toBeTruthy();
    const reader = onRes.body!.getReader();
    const decoder = new TextDecoder();
    let chunks = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks += 1;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    expect(chunks).toBeGreaterThan(1);
    expect(text).toBe(offText);
    expect(text).toContain('ENDMARKER');
    expect(text).toContain('😀'.repeat(100));
  });

  it('caps rewind responses including the wrapper under the predicate', async () => {
    const { POST: rewindSession } = await import('@/app/api/sessions/[id]/rewind/route');
    const sessionId = seedOversizedSession();
    const detail = getStore().getSession(sessionId)!;
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const res = await rewindSession(
      new Request(`http://localhost/api/sessions/${sessionId}/rewind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messageId: detail.messages[detail.messages.length - 1]!.id,
          mode: 'conversation',
        }),
      }),
      { params: Promise.resolve({ id: sessionId }) },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(byteLength(text)).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    const parsed = JSON.parse(text) as {
      session: { messages: Array<{ content: string }> };
    };
    expect(parsed.session.messages).toHaveLength(3);
    expect(parsed.session.messages.some((m) => m.content === 'final-marker')).toBe(true);
  });
});

describe('read-time session redaction', () => {
  const HEX64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

  function seedLegacyRows(sentinel: string): string {
    const store = getStore();
    const session = store.createSession({
      title: `Legacy ${sentinel} rows`,
      systemPrompt: `prompt ${sentinel} text`,
    });
    store.setTodos(session.id, [
      {
        id: 'todo-1',
        content: `handle ${sentinel} and password=shapeonlysecret99`,
        status: 'pending',
      },
    ]);
    store.appendMessage(session.id, 'user', 'first prompt');
    store.appendMessage(session.id, 'user', contextSummaryContent(`summary ${sentinel} text`));
    const reply = store.appendMessage(session.id, 'assistant', 'working', {
      error: `failed ${sentinel}`,
    });
    const add = (
      tool: 'write_file' | 'bash' | 'read_file',
      args: Record<string, unknown>,
      result: string,
      data: unknown,
    ) => {
      const record = store.addToolCall({
        sessionId: session.id,
        messageId: reply.id,
        tool,
        args,
        status: 'success',
      });
      store.updateToolCall(record.id, { status: 'success', result, data });
    };
    add(
      'write_file',
      { path: '.env', content: `MY_SETTING=opaque-value-123\nKEY=${sentinel}` },
      `wrote ${sentinel}`,
      { path: '.env', diff: `+ENCRYPTION_KEY=${HEX64}` },
    );
    add('bash', { command: `echo ${sentinel}` }, `bash-out ${sentinel}`, null);
    add('read_file', { path: 'notes.txt' }, `ordinary ${sentinel}`, {
      path: 'notes.txt',
      content: sentinel,
    });
    add('read_file', { path: '.env' }, `cred ${sentinel} ENCRYPTION_KEY=${HEX64}`, {
      path: '.env',
      content: sentinel,
    });
    return session.id;
  }

  it('redacts legacy rows in detail and exports on copies while stored rows stay raw', async () => {
    const sentinel = 'readtimesecretvalue99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = sentinel;
    try {
      const sessionId = seedLegacyRows(sentinel);
      const detailRes = await getDetail(sessionId);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        session: {
          title: string;
          systemPrompt: string | null;
          todos: Array<{ content: string }>;
          messages: Array<{
            content: string;
            meta: { error?: string };
            toolCalls: Array<{
              tool: string;
              args: Record<string, unknown>;
              result: string | null;
              data: { content?: string; diff?: string } | null;
            }>;
          }>;
        };
      };
      expect(detail.session.title).not.toContain(sentinel);
      expect(detail.session.systemPrompt).not.toContain(sentinel);
      expect(detail.session.todos[0]!.content).not.toContain(sentinel);
      expect(detail.session.todos[0]!.content).not.toContain('shapeonlysecret99');
      const listRes = await listSessions();
      const list = (await listRes.json()) as { sessions: Array<{ id: string; title: string }> };
      expect(list.sessions.find((entry) => entry.id === sessionId)?.title).not.toContain(sentinel);
      const summary = detail.session.messages.find((m) => m.content.includes('<context-summary>'));
      expect(summary?.content).not.toContain(sentinel);
      expect(summary?.content).toContain('[redacted]');
      const errorMessage = detail.session.messages.find((m) => m.meta.error);
      expect(errorMessage?.meta.error).not.toContain(sentinel);
      const calls = detail.session.messages.flatMap((m) => m.toolCalls);
      const writeCall = calls.find((c) => c.tool === 'write_file')!;
      expect(JSON.stringify(writeCall.args)).not.toContain('opaque-value-123');
      expect(JSON.stringify(writeCall.args)).not.toContain(sentinel);
      expect(writeCall.data?.diff).not.toContain(HEX64);
      const bashCall = calls.find((c) => c.tool === 'bash')!;
      expect(bashCall.result).not.toContain(sentinel);
      const ordinaryRead = calls.find(
        (c) => c.tool === 'read_file' && (c.data?.content ?? '') === sentinel,
      )!;
      expect(ordinaryRead.result).toContain(sentinel);
      const credentialRead = calls.find(
        (c) => c.tool === 'read_file' && c.result?.startsWith('cred '),
      )!;
      expect(credentialRead.result).not.toContain(sentinel);
      expect(credentialRead.result).not.toContain(HEX64);
      expect(credentialRead.data?.content).not.toContain(sentinel);

      // Stored rows are unchanged by serialization.
      const stored = getStore().getSession(sessionId)!;
      expect(stored.title).toContain(sentinel);
      expect(stored.systemPrompt).toContain(sentinel);
      expect(JSON.stringify(stored.todos)).toContain(sentinel);
      expect(stored.messages.some((m) => m.content.includes(sentinel))).toBe(true);

      const ctx = { params: Promise.resolve({ id: sessionId }) };
      const jsonRes = await exportSession(
        new Request(`http://localhost/api/sessions/${sessionId}/export?format=json`),
        ctx,
      );
      const jsonText = await jsonRes.text();
      expect(jsonText).not.toContain(`Legacy ${sentinel}`);
      expect(jsonText).not.toContain(`prompt ${sentinel}`);
      expect(jsonText).not.toContain('opaque-value-123');
      expect(jsonText).not.toContain(`bash-out ${sentinel}`);
      expect(jsonText).not.toContain(`failed ${sentinel}`);
      // The exempt ordinary read legitimately carries the sentinel raw.
      expect(jsonText).toContain(`ordinary ${sentinel}`);

      const mdRes = await exportSession(
        new Request(`http://localhost/api/sessions/${sessionId}/export`),
        ctx,
      );
      const markdown = await mdRes.text();
      expect(markdown).not.toContain(`Legacy ${sentinel}`);
      expect(markdown).not.toContain(`summary ${sentinel}`);
      expect(markdown).not.toContain('opaque-value-123');
      expect(markdown).not.toContain(`bash-out ${sentinel}`);
      expect(markdown).toContain(`ordinary ${sentinel}`);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('masks a store-only credential in detail and both export forms', async () => {
    const secret = 'storeonlysecretvalue99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    delete process.env.FORGE_ACCESS_TOKEN;
    try {
      const store = getStore();
      store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: secret });
      const session = store.createSession({
        title: `title ${secret}`,
        systemPrompt: `prompt ${secret}`,
      });
      store.appendMessage(session.id, 'user', 'hello');
      const reply = store.appendMessage(session.id, 'assistant', 'working');
      const record = store.addToolCall({
        sessionId: session.id,
        messageId: reply.id,
        tool: 'write_file',
        args: { path: 'notes.txt', content: `value ${secret}` },
        status: 'success',
      });
      store.updateToolCall(record.id, {
        status: 'success',
        result: `wrote ${secret}`,
        data: null,
      });
      const ctx = { params: Promise.resolve({ id: session.id }) };
      const detailText = await (
        await getSessionRoute(new Request(`http://localhost/api/sessions/${session.id}`), ctx)
      ).text();
      const jsonText = await (
        await exportSession(
          new Request(`http://localhost/api/sessions/${session.id}/export?format=json`),
          ctx,
        )
      ).text();
      const markdown = await (
        await exportSession(new Request(`http://localhost/api/sessions/${session.id}/export`), ctx)
      ).text();
      expect(detailText).not.toContain(secret);
      expect(jsonText).not.toContain(secret);
      expect(markdown).not.toContain(secret);
      expect(getStore().getSession(session.id)!.title).toContain(secret);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('keeps a rotated-away secret masked in pending listings with option ids intact', async () => {
    const secretA = 'rotationsecretA99x';
    const secretB = 'rotationsecretB99x';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secretA;
    const store = getStore();
    const session = store.createSession({ title: 'Rot probe' });
    const registry = getRunRegistry();
    registry.start(session.id, 'run-rot');
    const controller = new AbortController();
    try {
      const tool = getTool('ask_user')!;
      const deps = {
        sessionId: session.id,
        prompt: 'go',
        llm: { stream: async function* () {} } as never,
        model: 'test-model',
        permissionMode: 'auto' as const,
        workspace: process.cwd(),
        dataDir: process.cwd(),
        signal: controller.signal,
        emit: () => undefined,
        secrets: () => collectGuardedSecrets(store),
        requestApproval: async () => ({ decision: 'allow' as const }),
        askUser: (
          question: string,
          options: string[] | undefined,
          callId: string | undefined,
          optionIds: string[] | undefined,
          displayOptions: string[] | undefined,
          interactionId?: string,
          toolCallInstanceId?: string,
        ) =>
          registry.requestQuestion(
            session.id,
            {
              callId: callId!,
              interactionId: interactionId ?? 'int-q-rot',
              toolCallInstanceId: toolCallInstanceId ?? callId!,
              question,
              options,
              optionIds,
              createdAt: new Date().toISOString(),
            },
            controller.signal,
            displayOptions,
          ),
      };
      const execution = executeToolCall(
        {
          id: 'q-rot',
          name: 'ask_user',
          arguments: JSON.stringify({
            question: `which ${secretA}?`,
            options: [`first ${secretA}`, `second ${secretA}`],
          }),
        },
        {
          deps,
          runId: 'run-rot',
          messageId: 'm1',
          toolMap: new Map([['ask_user', tool]]),
          allowedTools: new Set(),
          persist: false,
          todos: [],
          setTodos: () => undefined,
          captureSnapshot: () => undefined,
        },
      );
      await vi.waitFor(() => {
        expect(registry.listPending(session.id).questions).toHaveLength(1);
      });
      process.env.FORGE_ACCESS_TOKEN = secretB;
      // The no-explicit-secrets listing path masks from retained coverage too.
      const direct = getPendingInteractions(session.id);
      expect(direct.questions[0]!.question).not.toContain(secretA);
      expect(JSON.stringify(direct.questions[0]!.options)).not.toContain(secretA);
      expect(direct.questions[0]!.optionIds).toHaveLength(2);
      const res = await getSessionRoute(
        new Request(`http://localhost/api/sessions/${session.id}`),
        { params: Promise.resolve({ id: session.id }) },
      );
      const body = (await res.json()) as {
        pending: {
          questions: Array<{
            question: string;
            options?: string[];
            optionIds?: string[];
            interactionId?: string;
          }>;
        };
      };
      const pending = body.pending.questions[0]!;
      expect(pending.question).not.toContain(secretA);
      expect(pending.question).not.toContain(secretB);
      expect(JSON.stringify(pending.options)).not.toContain(secretA);
      expect(pending.optionIds).toHaveLength(2);
      expect(pending.optionIds![0]).not.toBe(pending.optionIds![1]);
      registry.answerQuestion(
        session.id,
        'q-rot',
        pending.interactionId!,
        'ignored',
        pending.optionIds![1],
        [],
      );
      const result = await execution;
      expect(result.history[0]!.content).toContain('second [redacted]');
    } finally {
      controller.abort();
      registry.finish(session.id, 'aborted');
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('feeds one secret snapshot to pending questions and session fields in one GET', async () => {
    const sentinel = 'sharedsnapshotsecret99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    const registry = getRunRegistry();
    let startedSessionId = '';
    try {
      const sessionId = seedLegacyRows(sentinel);
      startedSessionId = sessionId;
      registry.start(sessionId, 'run-shared-snapshot');
      void registry.requestQuestion(
        sessionId,
        {
          callId: 'q-shared',
          interactionId: 'int-q-shared',
          toolCallInstanceId: 'inst-q-shared',
          question: `which ${sentinel}?`,
          options: [`opt ${sentinel}`],
          optionIds: ['oid-shared'],
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      // The sentinel becomes configured only after registration; the one
      // response snapshot must mask both surfaces.
      process.env.FORGE_ACCESS_TOKEN = sentinel;
      const res = await getDetail(sessionId);
      const body = (await res.json()) as {
        session: { todos: Array<{ content: string }> };
        pending: {
          questions: Array<{
            question: string;
            options?: string[];
            optionIds?: string[];
            interactionId?: string;
          }>;
        };
      };
      expect(body.pending.questions[0]!.question).not.toContain(sentinel);
      expect(body.pending.questions[0]!.options?.[0]).not.toContain(sentinel);
      expect(body.pending.questions[0]!.optionIds).toEqual(['oid-shared']);
      expect(body.session.todos[0]!.content).not.toContain(sentinel);
    } finally {
      if (startedSessionId) registry.finish(startedSessionId, 'completed');
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});
