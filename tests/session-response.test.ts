import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as getSessionRoute, PATCH as patchSession } from '@/app/api/sessions/[id]/route';
import { GET as listSessions } from '@/app/api/sessions/route';
import { GET as exportSession } from '@/app/api/sessions/[id]/export/route';
import { getStore, resetStoreForTests } from '@/lib/db';
import { SESSION_RESPONSE_BUDGET_BYTES } from '@/lib/session-response';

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
