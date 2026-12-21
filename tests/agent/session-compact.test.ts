import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactSessionHistory } from '@/lib/agent/session-compact';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { HarnessStore, resetStoreForTests } from '@/lib/db';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';

let store: HarnessStore;
let dbPath: string;
let workspace: string;

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-compact-'));
  dbPath = path.join(dir, 'test.db');
  workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  store = new HarnessStore(dbPath);
});

afterEach(() => {
  store.close();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
});

function scriptedList(text: string) {
  return async function* (request: LLMRequest): AsyncGenerator<LLMChunk> {
    expect(request.messages[0]?.role).toBe('system');
    yield { type: 'text', delta: text };
  };
}

describe('compactSessionHistory', () => {
  it('rejects while a run is active', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'prompt');
    const registry = getRunRegistry();
    const run = registry.start(session.id, 'run-1');
    try {
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'running',
        charsAfter: null,
        overBudget: null,
        maxChars: 160_000,
      });
    } finally {
      registry.finish(session.id, 'completed');
      void run;
    }
  });

  it('returns nothing-to-drop for an empty session without resolving credentials', async () => {
    const session = store.createSession();
    const llmFactory = vi.fn(async () => {
      throw new Error('must not be called');
    });
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'nothing-to-drop',
      droppedMessages: 0,
      charsAfter: 0,
      overBudget: false,
      maxChars: 160_000,
    });
    expect(llmFactory).not.toHaveBeenCalled();
  });

  it('reports missing sessions', async () => {
    const result = await compactSessionHistory({
      sessionId: 'does-not-exist',
      store,
      workspace,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'missing-session',
      charsAfter: null,
      overBudget: null,
      maxChars: 160_000,
    });
  });

  it('reports nothing to drop for short histories', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'prompt');
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: scriptedList('unused') }) as never,
    });
    expect(result).toMatchObject({ ok: false, reason: 'nothing-to-drop' });
  });

  it('refuses a droppable window too small to beat the summary wrapper', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'hi');
    for (let index = 1; index <= 13; index += 1) {
      store.appendMessage(session.id, 'user', `m${index}`);
    }
    const llmFactory = vi.fn(async () => {
      throw new Error('must not be called');
    });
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'nothing-to-drop',
      droppedMessages: 0,
      charsBefore: 32,
      charsAfter: 32,
      overBudget: false,
    });
    expect(llmFactory).not.toHaveBeenCalled();
    expect(store.getSession(session.id)!.messages).toHaveLength(14);
  });

  it('refuses to persist a summary larger than the window it replaces', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', 'x'.repeat(100));
    }
    for (let index = 0; index < 12; index += 1) {
      store.appendMessage(session.id, 'user', `tail-${index}`);
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: scriptedList('s'.repeat(8000)) }) as never,
    });
    expect(result).toMatchObject({ ok: false, reason: 'nothing-to-drop', droppedMessages: 0 });
    expect(result.charsAfter).toBe(result.charsBefore);
    const persisted = store.getSession(session.id)!;
    expect(persisted.messages).toHaveLength(28);
    expect(persisted.messages.some((m) => m.content.includes('<context-summary>'))).toBe(false);
  });

  it('refreshes counts when the session grows during a non-reducing summarization', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', 'x'.repeat(100));
    }
    for (let index = 0; index < 12; index += 1) {
      store.appendMessage(session.id, 'user', `tail-${index}`);
    }
    const growing = async function* (): AsyncGenerator<LLMChunk> {
      store.appendMessage(session.id, 'user', 'z'.repeat(7000));
      yield { type: 'text', delta: 's'.repeat(8000) };
    };
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: growing }) as never,
    });
    expect(result).toMatchObject({ ok: false, reason: 'nothing-to-drop', droppedMessages: 0 });
    expect(result.charsAfter).toBe(result.charsBefore + 7000);
    expect(result.overBudget).toBe(false);
  });

  it('summarizes, persists the summary and reports the savings', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'z'.repeat(500)}`);
    }
    const tailIds = ['tail-0', 'tail-1', 'tail-2'].map(
      (content) => store.appendMessage(session.id, 'user', content).id,
    );

    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: scriptedList('condensed older work') }) as never,
    });

    expect(result.ok).toBe(true);
    expect(result.reason).toBe('compacted');
    expect(result.droppedMessages).toBe(6);
    expect(result.charsAfter).toBeLessThan(result.charsBefore);
    expect(result.summary).toContain('condensed older work');
    expect(result.summarySource).toBe('model');

    const messages = store.getSession(session.id)!.messages;
    // original prompt + summary + newest 12 messages (old-6..old-14, tails).
    expect(messages).toHaveLength(14);
    expect(messages[0]!.content).toBe('original prompt');
    expect(messages[1]!.content).toContain('<context-summary>');
    expect(messages[1]!.content).toContain('condensed older work');
    expect(messages[2]!.content).toContain('old-6');
    expect(messages.slice(-3).map((message) => message.id)).toEqual(tailIds);
  });

  it('compacts the same session twice in a row', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'z'.repeat(500)}`);
    }
    let summaryText = 'first condensed summary';
    let transcript = '';
    const capture = async function* (request: LLMRequest): AsyncGenerator<LLMChunk> {
      transcript = String(request.messages[1]?.content ?? '');
      yield { type: 'text', delta: summaryText };
    };
    const llmFactory = async () => ({ stream: capture }) as never;

    const first = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory,
    });
    expect(first.ok).toBe(true);
    expect(first.droppedMessages).toBe(3);
    expect(store.getSession(session.id)!.messages).toHaveLength(14);

    // The inserted summary sorts second by created_at but last by rowid;
    // the second compaction must judge its boundary in the same order
    // getSession returns, or it refuses as stale and can never re-run.
    summaryText = 'second condensed';
    const second = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory,
    });
    expect(second.ok).toBe(true);
    expect(second.reason).toBe('compacted');
    expect(second.droppedMessages).toBe(1);
    const afterSecond = store.getSession(session.id)!.messages;
    expect(afterSecond).toHaveLength(14);
    expect(afterSecond[1]!.content).toContain('second condensed');
    expect(afterSecond[2]!.content).toContain('old-3');

    // After enough appends the cut passes the old summary's rowid slot:
    // the summarized window and the dropped rows must still be one set.
    for (let index = 0; index < 12; index += 1) {
      store.appendMessage(session.id, 'user', `new-${index} ${'y'.repeat(200)}`);
    }
    summaryText = 'third condensed';
    const third = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory,
    });
    expect(third.ok).toBe(true);
    expect(third.droppedMessages).toBe(13);
    expect(transcript).toContain('old-14');
    expect(transcript).toContain('second condensed');
    expect(transcript).not.toContain('new-0');
    const afterThird = store.getSession(session.id)!.messages;
    expect(afterThird).toHaveLength(14);
    expect(afterThird[2]!.content).toContain('new-0');
    expect(afterThird.some((message) => message.content.startsWith('old-'))).toBe(false);
  });

  it('reports running with zero savings when a run claims during summarization', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'z'.repeat(400)}`);
    }
    const claimDuringSummary = async function* (): AsyncGenerator<LLMChunk> {
      // A run claims the session while the summary is being produced:
      // the write transaction must refuse and say so.
      store.claimSessionRun(
        session.id,
        {
          model: session.model,
          providerId: session.providerId,
          permissionMode: session.permissionMode,
        },
        'race-run',
      );
      yield { type: 'text', delta: 'condensed' };
    };
    try {
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => ({ stream: claimDuringSummary }) as never,
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('running');
      expect(result.droppedMessages).toBe(0);
      expect(result.droppedToolCalls).toBe(0);
      expect(result.charsAfter).toBe(result.charsBefore);
      expect(result.summary).toBeNull();
      // Nothing was dropped: the original history is intact.
      expect(store.getSession(session.id)!.messages).toHaveLength(16);
    } finally {
      store.releaseSessionRun(session.id, 'race-run', 'idle');
    }
  });

  it('reports missing-session when the session is deleted during summarization', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'z'.repeat(400)}`);
    }
    const deleteDuringSummary = async function* (): AsyncGenerator<LLMChunk> {
      // The session vanishes while the summary is being produced: the
      // refusal is a missing session, not a changed boundary.
      store.deleteSession(session.id);
      yield { type: 'text', delta: 'condensed' };
    };
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: deleteDuringSummary }) as never,
    });
    expect(result).toMatchObject({ ok: false, reason: 'missing-session' });
    expect(result.droppedMessages).toBe(0);
    expect(result.charsAfter).toBeNull();
    expect(result.overBudget).toBeNull();
    expect(result.maxChars).toBe(160_000);
    expect(result.summary).toBeNull();
    expect(store.getSession(session.id)).toBeNull();
  });

  it('summarizes exactly the raw rows it drops when tool calls expand history', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    const dropA = store.appendMessage(session.id, 'assistant', `drop-a ${'z'.repeat(400)}`);
    store.addToolCall({
      sessionId: session.id,
      messageId: dropA.id,
      id: 'call-a1',
      tool: 'bash',
      args: { command: 'a' },
    });
    store.addToolCall({
      sessionId: session.id,
      messageId: dropA.id,
      id: 'call-a2',
      tool: 'bash',
      args: { command: 'b' },
    });
    store.appendMessage(session.id, 'user', `drop-b ${'z'.repeat(400)}`);
    const dropC = store.appendMessage(session.id, 'assistant', `drop-c ${'z'.repeat(400)}`);
    store.addToolCall({
      sessionId: session.id,
      messageId: dropC.id,
      id: 'call-c1',
      tool: 'bash',
      args: { command: 'c' },
    });
    for (let index = 4; index < 16; index += 1) {
      store.appendMessage(session.id, 'user', `keepme-${index}`);
    }
    let transcript = '';
    const capture = async function* (request: LLMRequest): AsyncGenerator<LLMChunk> {
      transcript = String(request.messages[1]?.content ?? '');
      yield { type: 'text', delta: 'window summary' };
    };
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: capture }) as never,
    });
    expect(result.ok).toBe(true);
    // Raw window: 16 rows, keep first + newest 12, drop the middle 3.
    expect(result.droppedMessages).toBe(3);
    expect(result.droppedToolCalls).toBe(3);
    expect(transcript).toContain('drop-a');
    expect(transcript).toContain('drop-b');
    expect(transcript).toContain('drop-c');
    expect(transcript).not.toContain('keepme-4');
    expect(transcript).not.toContain('original prompt');
    const messages = store.getSession(session.id)!.messages;
    expect(messages).toHaveLength(14);
    expect(messages[0]!.content).toBe('original prompt');
    expect(messages[1]!.content).toContain('window summary');
    expect(messages[2]!.content).toBe('keepme-4');
    expect(result.charsAfter).toBeLessThan(result.charsBefore);
  });

  it('reports an error result when the LLM factory throws', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'v'.repeat(400)}`);
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => {
        throw new Error('factory down');
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'error' });
    expect(result.summary).toBeNull();
  });

  it('refreshes counts when the session grows during factory resolution', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', 'x'.repeat(500));
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => {
        store.appendMessage(session.id, 'user', 'y'.repeat(5000));
        throw new Error('factory down');
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'error' });
    expect(result.charsAfter).toBe(result.charsBefore + 5000);
    expect(result.overBudget).toBe(false);
  });

  it('reports null counts when the session disappears during factory resolution', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', 'x'.repeat(500));
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => {
        store.deleteSession(session.id);
        throw new Error('factory down');
      },
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'error',
      charsAfter: null,
      overBudget: null,
    });
  });

  it('stringifies a non-Error summarizer failure into the error result', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'v'.repeat(400)}`);
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => {
        throw 'boom-string';
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'error', error: 'boom-string' });
  });

  it('falls back to the deterministic summary when the summarizer returns empty text', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'w'.repeat(400)}`);
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () =>
        ({
          stream: async function* (): AsyncGenerator<LLMChunk> {},
        }) as never,
    });
    expect(result.ok).toBe(true);
    expect(result.summarySource).toBe('fallback');
    const messages = store.getSession(session.id)!.messages;
    expect(messages[1]!.content).toContain('Older context omitted');
  });

  it('keeps real summary text that follows a long whitespace prefix', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'w'.repeat(400)}`);
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () =>
        ({ stream: scriptedList(`${' '.repeat(8000)}real summary`) }) as never,
    });
    expect(result.ok).toBe(true);
    const messages = store.getSession(session.id)!.messages;
    expect(messages[1]!.content).toContain('real summary');
  });

  it('reports over-budget success when the persisted tail still exceeds the budget', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 3; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'z'.repeat(400)}`);
    }
    for (let index = 0; index < 12; index += 1) {
      store.appendMessage(session.id, 'user', `tail-${index} ${'t'.repeat(20_000)}`);
    }
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: scriptedList('condensed older work') }) as never,
    });
    expect(result.ok).toBe(true);
    expect(result.reason).toBe('compacted');
    expect(result.overBudget).toBe(true);
    expect(result.maxChars).toBe(160_000);
    expect(result.charsAfter).toBeGreaterThan(160_000);
    expect(result.charsAfter!).toBeLessThan(result.charsBefore);
  });

  it('reports nothing-to-drop over budget without resolving credentials', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'x'.repeat(200_000));
    const llmFactory = vi.fn(async () => {
      throw new Error('must not be called');
    });
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'nothing-to-drop',
      charsAfter: 200_000,
      overBudget: true,
      maxChars: 160_000,
    });
    expect(llmFactory).not.toHaveBeenCalled();
  });

  it('recomputes refreshed counts for a transaction running refusal over budget', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 3; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'z'.repeat(400)}`);
    }
    for (let index = 0; index < 12; index += 1) {
      store.appendMessage(session.id, 'user', `tail-${index} ${'t'.repeat(20_000)}`);
    }
    const claimDuringSummary = async function* (): AsyncGenerator<LLMChunk> {
      store.claimSessionRun(
        session.id,
        {
          model: session.model,
          providerId: session.providerId,
          permissionMode: session.permissionMode,
        },
        'race-run-over',
      );
      store.appendMessage(session.id, 'user', 'late arrival');
      yield { type: 'text', delta: 'condensed' };
    };
    try {
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => ({ stream: claimDuringSummary }) as never,
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('running');
      expect(result.overBudget).toBe(true);
      expect(result.maxChars).toBe(160_000);
      // Refreshed from the current session, including the late arrival that
      // the pre-summarization snapshot never saw.
      expect(result.charsAfter).toBe(result.charsBefore + 'late arrival'.length);
    } finally {
      store.releaseSessionRun(session.id, 'race-run-over', 'idle');
    }
  });

  it('compacts through the production path without test seams', async () => {
    // The real store singleton, workspace resolution and LLM factory all run.
    // The custom provider points at a closed port, so the summarizer fails
    // fast and compaction falls back to its deterministic summary note.
    process.env.HARNESS_WORKSPACES = path.dirname(workspace);
    process.env.FORGE_CUSTOM_BASE_URL = 'http://127.0.0.1:9/v1';
    const session = store.createSession({ providerId: 'custom', model: 'local-model' });
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${'w'.repeat(400)}`);
    }
    store.appendMessage(session.id, 'assistant', 'recent answer');

    (globalThis as { __harnessStore?: HarnessStore }).__harnessStore = store;
    try {
      const result = await compactSessionHistory({ sessionId: session.id });
      expect(result.ok).toBe(true);
      expect(result.droppedMessages).toBeGreaterThan(0);
      expect(result.summary).toContain('Older context omitted');
      expect(result.summarySource).toBe('fallback');
      const messages = store.getSession(session.id)!.messages;
      expect(messages[0]!.content).toBe('original prompt');
      expect(messages[1]!.content).toContain('<context-summary>');
    } finally {
      resetStoreForTests();
      delete process.env.FORGE_CUSTOM_BASE_URL;
    }
  });
});

describe('manual compaction summary redaction', () => {
  function seedDroppable(session: { id: string }, unit: string): void {
    store.appendMessage(session.id, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(session.id, 'user', `old-${index} ${unit.repeat(500)}`);
    }
    for (let index = 0; index < 3; index += 1) {
      store.appendMessage(session.id, 'user', `tail-${index}`);
    }
  }

  it('redacts the summary before persisting and returning it', async () => {
    const secret = 'manualcompactsecret99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const session = store.createSession();
      seedDroppable(session, 'z');
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => ({ stream: scriptedList(`condensed ${secret} summary`) }),
      });
      expect(result.ok).toBe(true);
      expect(result.summary).not.toContain(secret);
      expect(result.summary).toContain('[redacted]');
      expect(result.charsAfter).toBeLessThan(result.charsBefore);
      const persisted = store.getSession(session.id)!;
      const summaryMessage = persisted.messages.find((m) =>
        m.content.includes('<context-summary>'),
      );
      expect(summaryMessage?.content).not.toContain(secret);
      expect(summaryMessage?.content).toContain('[redacted]');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('redacts before the 8,000 slice so no boundary fragment persists', async () => {
    const secret = 'crossingsecretvalue12345678901234567890';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const session = store.createSession();
      seedDroppable(session, 'w'.repeat(4));
      const summaryText = `${'A'.repeat(7_980)}${secret}${'B'.repeat(500)}`;
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => ({ stream: scriptedList(summaryText) }),
      });
      expect(result.ok).toBe(true);
      expect(result.summary).not.toContain(secret);
      expect(result.summary).not.toContain(secret.slice(0, 20));
      expect(result.summary).toContain('[redacted]');
      expect(result.summary!.length).toBeLessThanOrEqual(8_000);
      const persisted = store.getSession(session.id)!;
      const summaryMessage = persisted.messages.find((m) =>
        m.content.includes('<context-summary>'),
      );
      expect(summaryMessage?.content).not.toContain(secret.slice(0, 20));
      expect(summaryMessage?.content).toContain('[redacted]');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('redacts configured tokens from the summarizer request transcript', async () => {
    const secret = 'summarizertranscriptsecret1';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'original prompt');
      store.appendMessage(session.id, 'user', `operator note ${secret}`);
      const toolMessage = store.appendMessage(session.id, 'assistant', 'running checks');
      const record = store.addToolCall({
        sessionId: session.id,
        messageId: toolMessage.id,
        tool: 'bash',
        args: { command: 'echo check' },
        status: 'success',
      });
      store.updateToolCall(record.id, { status: 'success', result: `output ${secret}` });
      for (let index = 0; index < 13; index += 1) {
        store.appendMessage(session.id, 'user', `old-${index} ${'z'.repeat(500)}`);
      }
      for (let index = 0; index < 3; index += 1) {
        store.appendMessage(session.id, 'user', `tail-${index}`);
      }
      let transcript = '';
      const capture = async function* (request: LLMRequest): AsyncGenerator<LLMChunk> {
        transcript = String(request.messages[1]?.content ?? '');
        yield { type: 'text', delta: 'condensed safely' };
      };
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => ({ stream: capture }),
      });
      expect(result.ok).toBe(true);
      expect(transcript).not.toContain(secret);
      expect(transcript).toContain('[redacted]');
      // Redaction happens on the summarizer copy only; kept rows are untouched
      // (the dropped token-bearing rows leave through compaction itself).
      const persisted = store.getSession(session.id)!;
      expect(persisted.messages[0]!.content).toBe('original prompt');
      expect(persisted.messages.at(-1)!.content).toBe('tail-2');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('redacts LLM client creation errors', async () => {
    const secret = 'compactclientsecret99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const session = store.createSession();
      seedDroppable(session, 'z');
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => {
          throw new Error(`no client ${secret}`);
        },
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('error');
      expect(result.error).not.toContain(secret);
      expect(result.error).toContain('[redacted]');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});
