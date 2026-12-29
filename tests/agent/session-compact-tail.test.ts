import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactSessionHistory } from '@/lib/agent/session-compact';
import { HarnessStore } from '@/lib/db';
import type { LLMChunk, LLMRequest } from '@/lib/agent/types';

let store: HarnessStore;
let dir: string;
let workspace: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-compact-tail-'));
  workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  store = new HarnessStore(path.join(dir, 'test.db'));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function scripted(text: string) {
  return async function* (_request: LLMRequest): AsyncGenerator<LLMChunk> {
    yield { type: 'text', delta: text };
  };
}

describe('manual compaction summary tail', () => {
  it('masks the tail after the 8,000-char slice in result and persisted row', async () => {
    const session = store.createSession();
    store.appendMessage(session.id, 'user', 'prompt');
    for (let index = 0; index < 20; index += 1) {
      store.appendMessage(session.id, 'user', `m${index} ${'x'.repeat(2_000)}`);
    }
    const tail = 'note https://user:1234';
    const longSummary = 'y'.repeat(8_000 - tail.length) + tail + ' trailing summary text';
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: scripted(longSummary) }) as never,
    });
    expect(result.ok).toBe(true);
    expect(result.summary).not.toContain('https://user:1234');
    expect(result.summary!.endsWith('note [redacted]')).toBe(true);
    const persisted = store.getSession(session.id)!.messages;
    const summaryRow = persisted.find((message) =>
      message.content.startsWith('<context-summary>'),
    )!;
    expect(summaryRow.content).toContain('note [redacted]');
    expect(summaryRow.content).not.toContain('https://user:1234');
  });
  it('returns an error result when the project workspace folder is missing', async () => {
    const projectDir = fs.mkdtempSync(path.join(dir, 'missing-project-'));
    const project = store.createProject({ name: 'Gone', path: projectDir });
    const session = store.createSession({
      permissionMode: 'auto',
      projectId: project.id,
      workspacePath: projectDir,
    });
    store.appendMessage(session.id, 'user', 'prompt');
    for (let index = 0; index < 16; index += 1) {
      store.appendMessage(session.id, 'user', `m${index} ${'x'.repeat(2_000)}`);
    }
    fs.rmSync(projectDir, { recursive: true, force: true });
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      llmFactory: async () => ({ stream: scripted('summary') }) as never,
    });
    expect(result).toMatchObject({ ok: false, reason: 'error', droppedMessages: 0 });
    expect(result.error).toMatch(/does not exist/);
  });
});

describe('manual compaction refusal reasons', () => {
  function seed(sessionId: string): void {
    store.appendMessage(sessionId, 'user', 'original prompt');
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(sessionId, 'user', `old-${index} ${'z'.repeat(400)}`);
    }
  }

  it('reports changed when a concurrent compaction moves the boundary during summarization', async () => {
    const session = store.createSession();
    seed(session.id);
    const innerCompact = async function* (): AsyncGenerator<LLMChunk> {
      // A concurrent compaction drops the same window first, moving the
      // boundary the outer persist expected to find.
      store.compactSession(session.id, { keep: 12, summary: 'inner summary' });
      yield { type: 'text', delta: 'condensed' };
    };
    const result = await compactSessionHistory({
      sessionId: session.id,
      store,
      workspace,
      llmFactory: async () => ({ stream: innerCompact }) as never,
    });
    expect(result).toMatchObject({ ok: false, reason: 'changed', droppedMessages: 0 });
    expect(result.summary).toBeNull();
  });

  it('stringifies a non-Error workspace resolution failure', async () => {
    const session = store.createSession();
    seed(session.id);
    const realSession = store.getSession(session.id)!;
    const evil = { ...realSession };
    Object.defineProperty(evil, 'workspacePath', {
      get() {
        throw 'workspace-boom-string';
      },
    });
    const spy = vi.spyOn(store, 'getSession').mockImplementationOnce(() => evil as never);
    try {
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        llmFactory: async () => ({ stream: scripted('condensed') }) as never,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: 'error',
        error: 'workspace-boom-string',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('measures zero chars after when the session vanishes right after persisting', async () => {
    const session = store.createSession();
    seed(session.id);
    const original = store.compactSession.bind(store);
    const spy = vi.spyOn(store, 'compactSession').mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      const persisted = original(...args);
      if (persisted.compacted) store.deleteSession(session.id);
      return persisted;
    }) as typeof original);
    try {
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace,
        llmFactory: async () => ({ stream: scripted('condensed summary') }) as never,
      });
      expect(result.ok).toBe(true);
      expect(result.charsAfter).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});
