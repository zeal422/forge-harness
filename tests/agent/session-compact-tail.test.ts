import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
});
