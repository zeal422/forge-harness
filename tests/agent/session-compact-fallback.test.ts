import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactSessionHistory } from '@/lib/agent/session-compact';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { HarnessStore } from '@/lib/db';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';

let store: HarnessStore;
let dir: string;
let workspace: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-compact-fallback-'));
  workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  store = new HarnessStore(path.join(dir, 'test.db'));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function seedSession() {
  const session = store.createSession();
  store.appendMessage(session.id, 'user', 'original prompt');
  for (let index = 0; index < 15; index += 1) {
    store.appendMessage(session.id, 'user', `old-${index} ${'w'.repeat(400)}`);
  }
  return session;
}

function scripted(text: string) {
  return async function* (_request: LLMRequest): AsyncGenerator<LLMChunk> {
    yield { type: 'text', delta: text };
  };
}

describe('manual compaction fallback provenance', () => {
  it('marks a throwing summarizer as fallback', async () => {
    const session = seedSession();
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () =>
        ({
          stream: async function* (): AsyncGenerator<LLMChunk> {
            throw new Error('provider exploded');
          },
        }) as never,
    });
    expect(result).toMatchObject({ ok: true, reason: 'compacted', summarySource: 'fallback' });
    expect(result.summary).toContain('Older context omitted');
    const messages = store.getSession(session.id)!.messages;
    expect(messages[1]!.content).toContain('Older context omitted');
  });

  it('marks a non-Error throw as fallback', async () => {
    const session = seedSession();
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () =>
        ({
          stream: async function* (): AsyncGenerator<LLMChunk> {
            throw 'string failure';
          },
        }) as never,
    });
    expect(result.summarySource).toBe('fallback');
    expect(result.ok).toBe(true);
  });

  it('marks whitespace-only and empty-after-trim summaries as fallback', async () => {
    for (const text of ['   \n\t  ', '']) {
      const session = seedSession();
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => ({ stream: scripted(text) }) as never,
      });
      expect(result).toMatchObject({ ok: true, summarySource: 'fallback' });
      expect(result.summary).toContain('Older context omitted');
    }
  });

  it('marks a real model summary as model', async () => {
    const session = seedSession();
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: scripted('real condensed summary') }) as never,
    });
    expect(result).toMatchObject({ ok: true, summarySource: 'model' });
    expect(result.summary).toBe('real condensed summary');
  });

  it('reports null summarySource on refusals and errors', async () => {
    const missing = await compactSessionHistory({
      sessionId: 'does-not-exist',
      store,
      workspace,
    });
    expect(missing).toMatchObject({ ok: false, reason: 'missing-session', summarySource: null });

    const short = store.createSession();
    store.appendMessage(short.id, 'user', 'hi');
    const nothing = await compactSessionHistory({
      sessionId: short.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: scripted('unused') }) as never,
    });
    expect(nothing).toMatchObject({ ok: false, reason: 'nothing-to-drop', summarySource: null });

    const runningSession = seedSession();
    const registry = getRunRegistry();
    registry.start(runningSession.id, 'run-1');
    try {
      const running = await compactSessionHistory({
        sessionId: runningSession.id,
        store,
        workspace,
      });
      expect(running).toMatchObject({ ok: false, reason: 'running', summarySource: null });
    } finally {
      registry.finish(runningSession.id, 'completed');
    }

    const errorSession = seedSession();
    const errored = await compactSessionHistory({
      sessionId: errorSession.id,
      store,
      workspace,
      llmFactory: async () => {
        throw new Error('no credentials');
      },
    });
    expect(errored).toMatchObject({ ok: false, reason: 'error', summarySource: null });
  });
});
