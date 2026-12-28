import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as exportSession } from '@/app/api/sessions/[id]/export/route';
import { getStore, resetStoreForTests } from '@/lib/db';
import { contextSummaryContent } from '@/lib/agent/compaction';
import { historyFromMessages } from '@/lib/agent/history';
import { redactContextSummaryContent } from '@/lib/agent/run-secrets';
import { fitSessionResponse, redactedSessionCopy } from '@/lib/session-response';

const SECRET = 'legacyrowsecretvalue99';
let previousToken: string | undefined;

beforeEach(() => {
  resetStoreForTests();
  previousToken = process.env.FORGE_ACCESS_TOKEN;
  process.env.FORGE_ACCESS_TOKEN = SECRET;
});

afterEach(() => {
  resetStoreForTests();
  if (previousToken === undefined) delete process.env.FORGE_ACCESS_TOKEN;
  else process.env.FORGE_ACCESS_TOKEN = previousToken;
});

function seed() {
  const store = getStore();
  const session = store.createSession({ title: `title ${SECRET}` });
  store.appendMessage(session.id, 'user', `please use ${SECRET} and http://redis:6379 sk-test`);
  store.appendMessage(session.id, 'assistant', 'note https://user:1234');
  store.appendMessage(session.id, 'assistant', 'note mango violet cello furnace');
  store.appendMessage(session.id, 'system', `sys ${SECRET} http://redis:6379`);
  store.appendMessage(
    session.id,
    'user',
    '<context-summary>\nsummary note https://user:1234\n</context-summary>',
  );
  return session.id;
}

describe('read-time legacy row redaction', () => {
  it('masks ordinary bodies and assistant tails on copies while stored rows stay raw', () => {
    const id = seed();
    const detail = getStore().getSession(id)!;
    const copy = redactedSessionCopy(detail, [SECRET, 'mango violet cello furnace harbor']);
    const byIndex = copy.messages;
    expect(byIndex[0]!.content).toContain('[redacted]');
    expect(byIndex[0]!.content).not.toContain(SECRET);
    expect(byIndex[0]!.content).toContain('http://redis:6379');
    expect(byIndex[0]!.content).toContain('sk-test');
    expect(byIndex[1]!.content).toBe('note [redacted]');
    expect(byIndex[2]!.content).toBe('note [redacted]');
    expect(byIndex[3]!.content).not.toContain(SECRET);
    expect(byIndex[3]!.content).toContain('http://redis:6379');
    expect(byIndex[4]!.content).toContain('note [redacted]');
    expect(copy.title).not.toContain(SECRET);
    // Stored rows remain untouched.
    const stored = getStore().getSession(id)!;
    expect(JSON.stringify(stored.messages)).toContain(SECRET);
    expect(stored.messages[1]!.content).toBe('note https://user:1234');
    // fitSessionResponse with secrets applies the same copy redaction.
    const fitted = fitSessionResponse(detail, undefined, 0, [SECRET]);
    expect(fitted.session.messages[1]!.content).toBe('note [redacted]');
  });

  it('unwraps the canonical context-summary wrapper on copies and history', () => {
    const store = getStore();
    const session = store.createSession({});
    const canonical = contextSummaryContent('Older note https://user:1234');
    store.appendMessage(session.id, 'user', canonical);
    const detail = store.getSession(session.id)!;
    const expected =
      '<context-summary>\nOlder note [redacted]\n</context-summary>\n\n' +
      '(Earlier messages were compacted into this summary. Continue the task from here.)';
    const copy = redactedSessionCopy(detail, []);
    expect(copy.messages.at(-1)!.content).toBe(expected);
    expect(copy.messages.at(-1)!.content).not.toContain('user:1234');
    const history = historyFromMessages(detail.messages, []);
    const summaryRow = history.find((row) => row.content.includes('<context-summary>'));
    expect(summaryRow?.content).toBe(expected);
    // The stored canonical row stays raw for the next read copy.
    expect(store.getSession(session.id)!.messages.at(-1)!.content).toBe(canonical);
  });

  it('falls back to whole-content tail masking without a wrapper', () => {
    expect(redactContextSummaryContent('plain note https://user:1234', [])).toBe(
      'plain note [redacted]',
    );
  });

  it('unwraps to the final closing tag when the summary echoes one', () => {
    const store = getStore();
    const session = store.createSession({});
    const echoed =
      '<context-summary>\nfoo\n</context-summary>\nbar sk-partial\n</context-summary>\n\n' +
      '(Earlier messages were compacted into this summary. Continue the task from here.)';
    store.appendMessage(session.id, 'user', echoed);
    store.appendMessage(
      session.id,
      'user',
      '<context-summary>\nfoo\n</context-summary>\nbar mango violet\n</context-summary>',
    );
    const detail = store.getSession(session.id)!;
    const copy = redactedSessionCopy(detail, ['mango violet cello furnace harbor']);
    expect(copy.messages[0]!.content).toBe(
      '<context-summary>\nfoo\n</context-summary>\nbar [redacted]\n</context-summary>\n\n' +
        '(Earlier messages were compacted into this summary. Continue the task from here.)',
    );
    expect(copy.messages[0]!.content).not.toContain('sk-partial');
    expect(copy.messages[1]!.content).toBe(
      '<context-summary>\nfoo\n</context-summary>\nbar [redacted]\n</context-summary>',
    );
    const history = historyFromMessages(detail.messages, ['mango violet cello furnace harbor']);
    expect(history[0]!.content).toContain('bar [redacted]');
    expect(history[0]!.content).not.toContain('sk-partial');
    // Stored rows stay raw.
    expect(store.getSession(session.id)!.messages[0]!.content).toBe(echoed);
  });

  it('keeps identity for unchanged messages with clean tool calls', () => {
    const store = getStore();
    const session = store.createSession({});
    const assistantRow = store.appendMessage(session.id, 'assistant', 'working');
    store.addToolCall({
      sessionId: session.id,
      messageId: assistantRow.id,
      tool: 'bash',
      args: { command: 'ls' },
      status: 'success',
    });
    const detail = store.getSession(session.id)!;
    const copy = redactedSessionCopy(detail, []);
    expect(copy.messages[0]).toBe(detail.messages[0]);
    expect(copy.messages[0]!.toolCalls[0]).toBe(detail.messages[0]!.toolCalls[0]);
  });

  it('masks assistant tails before trailing whitespace on read copies', () => {
    const store = getStore();
    const session = store.createSession({});
    store.appendMessage(session.id, 'assistant', 'note https://user:pass\n');
    store.appendMessage(session.id, 'assistant', 'note sk-part\n');
    store.appendMessage(session.id, 'assistant', 'note mango violet\n');
    const copy = redactedSessionCopy(store.getSession(session.id)!, [
      'mango violet cello furnace harbor',
    ]);
    expect(copy.messages[0]!.content).toBe('note [redacted]\n');
    expect(copy.messages[1]!.content).toBe('note [redacted]\n');
    expect(copy.messages[2]!.content).toBe('note [redacted]\n');
  });

  it('masks tails in JSON and markdown exports', async () => {
    const id = seed();
    const jsonRes = await exportSession(
      new Request(`http://localhost/api/sessions/${id}/export?format=json`),
      { params: Promise.resolve({ id }) },
    );
    const jsonText = await jsonRes.text();
    expect(jsonText).not.toContain(SECRET);
    expect(jsonText).toContain('note [redacted]');
    const mdRes = await exportSession(new Request(`http://localhost/api/sessions/${id}/export`), {
      params: Promise.resolve({ id }),
    });
    const mdText = await mdRes.text();
    expect(mdText).not.toContain(SECRET);
    expect(mdText).toContain('note [redacted]');
    expect(mdText).toContain('http://redis:6379');
  });

  it('strips persisted reasoning from client copies, fitted responses, and exports', async () => {
    const store = getStore();
    const session = store.createSession({});
    store.appendMessage(session.id, 'assistant', 'visible answer', {
      reasoningContent: 'raw provider reasoning',
      thinkingBlocks: [
        {
          type: 'thinking',
          thinking: 'signed thought',
          signature: 'sig-abc',
          afterBlocks: 0,
          prefixHash: 'hashvalue123',
        },
      ],
      responsesOutput: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'enc-blob' }],
    });
    const detail = store.getSession(session.id)!;
    // The stored row keeps replay state for server-side protocol replay.
    expect(detail.messages[0]!.meta.reasoningContent).toBe('raw provider reasoning');
    expect(detail.messages[0]!.meta.thinkingBlocks).toHaveLength(1);
    expect(detail.messages[0]!.meta.responsesOutput).toHaveLength(1);

    const copy = redactedSessionCopy(detail, []);
    expect(copy.messages[0]!.meta.reasoningContent).toBeUndefined();
    expect(copy.messages[0]!.meta.thinkingBlocks).toBeUndefined();
    expect(copy.messages[0]!.meta.responsesOutput).toBeUndefined();
    expect(JSON.stringify(copy)).not.toContain('raw provider reasoning');
    expect(JSON.stringify(copy)).not.toContain('signed thought');
    expect(JSON.stringify(copy)).not.toContain('hashvalue123');
    expect(JSON.stringify(copy)).not.toContain('enc-blob');
    const fitted = fitSessionResponse(detail, undefined, 0, []);
    expect(fitted.session.messages[0]!.meta.reasoningContent).toBeUndefined();
    expect(fitted.session.messages[0]!.meta.thinkingBlocks).toBeUndefined();
    expect(fitted.session.messages[0]!.meta.responsesOutput).toBeUndefined();

    const jsonRes = await exportSession(
      new Request(`http://localhost/api/sessions/${session.id}/export?format=json`),
      { params: Promise.resolve({ id: session.id }) },
    );
    const jsonText = await jsonRes.text();
    expect(jsonText).not.toContain('raw provider reasoning');
    expect(jsonText).not.toContain('signed thought');
    expect(jsonText).not.toContain('hashvalue123');
    expect(jsonText).not.toContain('enc-blob');
    expect(jsonText).toContain('visible answer');
    // Still stored after every client-facing serialization.
    expect(store.getSession(session.id)!.messages[0]!.meta.reasoningContent).toBe(
      'raw provider reasoning',
    );
  });

  it('strips reasoning even when the same meta needed error redaction', () => {
    const store = getStore();
    const session = store.createSession({});
    store.appendMessage(session.id, 'assistant', 'answer', {
      error: `boom ${SECRET}`,
      reasoningContent: 'raw provider reasoning',
    });
    const copy = redactedSessionCopy(store.getSession(session.id)!, [SECRET]);
    expect(copy.messages[0]!.meta.error).not.toContain(SECRET);
    expect(copy.messages[0]!.meta.reasoningContent).toBeUndefined();
    expect(JSON.stringify(copy)).not.toContain('raw provider reasoning');
  });
});
