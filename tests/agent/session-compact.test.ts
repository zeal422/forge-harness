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
      expect(result).toMatchObject({ ok: false, reason: 'running' });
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
    expect(result).toMatchObject({ ok: false, reason: 'nothing-to-drop', droppedMessages: 0 });
    expect(llmFactory).not.toHaveBeenCalled();
  });

  it('reports missing sessions', async () => {
    const result = await compactSessionHistory({
      sessionId: 'does-not-exist',
      store,
      workspace,
    });
    expect(result).toMatchObject({ ok: false, reason: 'missing-session' });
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

    const messages = store.getSession(session.id)!.messages;
    // original prompt + summary + newest 12 messages (old-6..old-14, tails).
    expect(messages).toHaveLength(14);
    expect(messages[0]!.content).toBe('original prompt');
    expect(messages[1]!.content).toContain('<context-summary>');
    expect(messages[1]!.content).toContain('condensed older work');
    expect(messages[2]!.content).toContain('old-6');
    expect(messages.slice(-3).map((message) => message.id)).toEqual(tailIds);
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
      const messages = store.getSession(session.id)!.messages;
      expect(messages[0]!.content).toBe('original prompt');
      expect(messages[1]!.content).toContain('<context-summary>');
    } finally {
      resetStoreForTests();
      delete process.env.FORGE_CUSTOM_BASE_URL;
    }
  });
});
