import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';

class ScriptedLLM implements LLMClient {
  readonly requests: LLMRequest[] = [];
  constructor(private responses: Array<{ text?: string; chunks?: string[] }>) {}
  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const response = this.responses.shift() ?? { text: 'done' };
    for (const chunk of response.chunks ?? (response.text ? [response.text] : [])) {
      yield { type: 'text', delta: chunk };
    }
    yield { type: 'usage', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    yield { type: 'finish', reason: 'stop' };
  }
}

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-loop-tail-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
});

afterEach(() => {
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function deps(overrides: Partial<RunDeps> = {}): RunDeps {
  return {
    sessionId,
    prompt: 'do the thing',
    llm: new ScriptedLLM([{ text: 'done' }]),
    store,
    model: 'test-model',
    permissionMode: 'auto',
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    requestApproval: async () => ({ decision: 'allow' }) as const,
    askUser: async () => 'an answer',
    summarizer: async () => 'summary',
    maxHistoryChars: 10_000_000,
    ...overrides,
  };
}

function persistedAssistant(): string {
  const messages = store.getSession(sessionId)!.messages;
  return messages.filter((message) => message.role === 'assistant').at(-1)?.content ?? '';
}

describe('loop assistant tail masking', () => {
  it.each([
    ['note https://user:some-long-password', 'some-long-password'],
    ['note https://user:1234', '1234'],
    ['note sk-part', 'sk-part'],
  ])(
    'masks normal completion tail %j in emission and persistence',
    async (text, secretFragment) => {
      const result = await runAgentLoop(deps({ llm: new ScriptedLLM([{ text }]) }));
      expect(result.status).toBe('completed');
      const delta = events.find((event) => event.type === 'text_delta');
      const end = events.find((event) => event.type === 'assistant_end');
      expect(delta).toMatchObject({ delta: 'note [redacted]' });
      expect(end).toMatchObject({ content: 'note [redacted]' });
      expect(persistedAssistant()).toBe('note [redacted]');
      expect(JSON.stringify(events)).not.toContain(secretFragment);
    },
  );

  it('masks a truncated configured-secret prefix on normal completion', async () => {
    const secret = 'mango violet cello furnace harbor';
    const result = await runAgentLoop(
      deps({
        llm: new ScriptedLLM([{ text: 'note mango violet cello furnace' }]),
        secrets: [secret],
      }),
    );
    expect(result.status).toBe('completed');
    expect(persistedAssistant()).toBe('note [redacted]');
  });

  it('masks tails on the abort path in emission and persistence', async () => {
    const controller = new AbortController();
    class AbortingLLM implements LLMClient {
      async *stream(): AsyncGenerator<LLMChunk> {
        yield { type: 'text', delta: 'note https://user:1234' };
        controller.abort();
        throw new Error('Aborted');
      }
    }
    const result = await runAgentLoop(deps({ llm: new AbortingLLM(), signal: controller.signal }));
    expect(result.status).toBe('aborted');
    const delta = events.find((event) => event.type === 'text_delta');
    expect(delta).toMatchObject({ delta: 'note [redacted]' });
    expect(persistedAssistant()).toBe('note [redacted]');
  });

  it('keeps split provider chunks to one redacted delta', async () => {
    const result = await runAgentLoop(
      deps({
        llm: new ScriptedLLM([{ chunks: ['see https://user:pass', 'word@host end'] }]),
      }),
    );
    expect(result.status).toBe('completed');
    const deltas = events.filter((event) => event.type === 'text_delta');
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ delta: 'see https://user:[redacted]@host end' });
    expect(JSON.stringify(events)).not.toContain('password');
  });

  it('masks the assistant tail after the 4,000-char compaction slice only in the event', async () => {
    for (let index = 0; index < 30; index += 1) {
      store.appendMessage(sessionId, 'user', `message-${index} ${'x'.repeat(2_000)}`);
    }
    const tail = 'note https://user:1234';
    const longSummary = 'y'.repeat(4_000 - tail.length) + tail + ' trailing summary text';
    const llm = new ScriptedLLM([{ text: 'after compaction' }]);
    const result = await runAgentLoop(
      deps({
        llm,
        summarizer: async () => longSummary,
        maxHistoryChars: 32_000,
      }),
    );
    expect(result.status).toBe('completed');
    const compaction = events.find((event) => event.type === 'compaction');
    expect(compaction).toMatchObject({ type: 'compaction' });
    if (compaction?.type === 'compaction') {
      expect(compaction.summary.endsWith('note [redacted]')).toBe(true);
      expect(compaction.summary).not.toContain('1234');
      expect(compaction.summary.length).toBeLessThanOrEqual(4_000);
    }
    // The in-memory provider candidate keeps the full summary unchanged.
    const providerHistory = JSON.stringify(llm.requests[0]!.messages);
    expect(providerHistory).toContain('note https://user:1234 trailing summary text');
  });
});
