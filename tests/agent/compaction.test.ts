import { describe, expect, it } from 'vitest';
import { compactHistory, createSummarizer, historyChars } from '@/lib/agent/compaction';
import type { AgentMessage, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';

function system(): AgentMessage {
  return { role: 'system', content: 'system prompt' };
}

describe('historyChars', () => {
  it('counts content and tool call payloads', () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'user', content: '12345' },
      {
        role: 'assistant',
        content: 'abc',
        toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }],
      },
    ];
    // system(13) + user(5) + assistant(3) + name(4) + arguments(16)
    expect(historyChars(messages)).toBe(13 + 5 + 3 + 4 + 16);
    expect(historyChars([])).toBe(0);
  });
});

describe('compactHistory', () => {
  it('returns history untouched when under the budget', async () => {
    const messages: AgentMessage[] = [system(), { role: 'user', content: 'hello' }];
    let calls = 0;
    const result = await compactHistory(messages, {
      maxChars: 1000,
      summarizer: async () => {
        calls += 1;
        return 'summary';
      },
    });
    expect(result.status).toBe('unchanged');
    expect(result.summary).toBeNull();
    expect(result.messages).toBe(messages);
    expect(calls).toBe(0);
  });

  it('summarizes dropped messages and keeps recent ones', async () => {
    const messages: AgentMessage[] = [system()];
    for (let index = 0; index < 30; index += 1) {
      messages.push({ role: 'user', content: `message-${index} ${'x'.repeat(10_000)}` });
    }
    const result = await compactHistory(messages, {
      maxChars: 70_000,
      keepRecent: 6,
      summarizer: async (dropped) => `summary of ${dropped.length} messages`,
    });
    expect(result.status).toBe('compacted');
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeLessThanOrEqual(70_000);
    expect(result.summary).toContain('summary of');
    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(historyChars(result.messages)).toBeLessThan(historyChars(messages));
    expect(result.messages[0]?.role).toBe('system');
    expect(result.messages[1]?.role).toBe('user');
    expect(result.messages[1]?.content).toContain('<context-summary>');
    expect(result.messages.at(-1)?.content).toContain('message-29');
  });

  it('uses default budgets when options omit them', async () => {
    const messages: AgentMessage[] = [system()];
    for (let index = 0; index < 14; index += 1) {
      messages.push({ role: 'user', content: `filler ${index} ${'w'.repeat(13_000)}` });
      messages.push({ role: 'assistant', content: 'ack' });
    }
    messages.push({ role: 'user', content: 'recent' });
    const result = await compactHistory(messages, {
      summarizer: async () => 'default budget summary',
    });
    expect(result.summary).toContain('default budget');
    expect(result.droppedMessages).toBeGreaterThan(0);
  });

  it('returns early when keepRecent swallows the whole history', async () => {
    const messages: AgentMessage[] = [system(), { role: 'user', content: 'x'.repeat(50_000) }];
    let calls = 0;
    const result = await compactHistory(messages, {
      maxChars: 1000,
      keepRecent: 50,
      summarizer: async () => {
        calls += 1;
        return 'nope';
      },
    });
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') expect(result.reason).toBe('trim-over-budget');
    expect(result.summary).toBeNull();
    expect(calls).toBe(0);
  });

  it('caps very large summaries', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'user', content: 'z'.repeat(50_000) },
      { role: 'user', content: 'recent' },
    ];
    const result = await compactHistory(messages, {
      maxChars: 1000,
      keepRecent: 1,
      summarizer: async () => 'S'.repeat(20_000),
    });
    // The returned summary is the full text on the compacted path and null
    // on this over-budget path; only the history candidate keeps the 8,000
    // cap that still busts a 1,000-char budget here.
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') {
      expect(result.reason).toBe('post-summary-over-budget');
      expect(result.droppedMessages).toBe(1);
    }
    expect(result.summary).toBeNull();
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.messages[1]?.content.length).toBeLessThan(9_000);
  });

  it('returns the full summary while the history candidate keeps the 8,000 slice', async () => {
    const sentinel = 'SENTINELCROSSING8000X';
    const messages: AgentMessage[] = [system()];
    for (let index = 0; index < 30; index += 1) {
      messages.push({ role: 'user', content: `message-${index} ${'x'.repeat(10_000)}` });
    }
    const fullSummary = `${'A'.repeat(7_990)}${sentinel}${'B'.repeat(5_000)}`;
    const result = await compactHistory(messages, {
      maxChars: 70_000,
      keepRecent: 6,
      summarizer: async () => fullSummary,
    });
    expect(result.status).toBe('compacted');
    if (result.status !== 'compacted') return;
    // The returned summary is whole, sentinel intact for caller redaction.
    expect(result.summary).toBe(fullSummary);
    expect(result.summary).toContain(sentinel);
    expect(result.summary.length).toBeGreaterThan(8_000);
    // The model-facing candidate keeps only the 8,000-capped slice.
    const candidateContent = result.messages[1]?.content ?? '';
    expect(candidateContent).not.toContain(sentinel);
    expect(candidateContent).toContain('A'.repeat(7_990));
    expect(candidateContent).toContain(sentinel.slice(0, 10));
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeLessThanOrEqual(70_000);
  });

  it('never starts the kept window on a tool result', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'user', content: 'old '.repeat(20_000) },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-1', name: 'read_file', arguments: '{}' }],
      },
      { role: 'tool', toolCallId: 'call-1', name: 'read_file', content: 'result' },
    ];
    const result = await compactHistory(messages, {
      maxChars: 20_000,
      keepRecent: 1,
      summarizer: async () => 'summary',
    });
    const kept = result.messages.slice(2);
    expect(kept[0]?.role).toBe('assistant');
    expect(kept[1]?.role).toBe('tool');
    expect(kept).toHaveLength(2);
  });

  it('falls back to a deterministic note when the summarizer fails', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'user', content: 'x'.repeat(50_000) },
      { role: 'user', content: 'recent' },
    ];
    const result = await compactHistory(messages, {
      maxChars: 1000,
      keepRecent: 1,
      summarizer: async () => {
        throw new Error('model unavailable');
      },
    });
    expect(result.summary).toContain('Older context omitted');
    expect(result.messages[1]?.content).toContain('context-summary');
  });
});

describe('createSummarizer', () => {
  class FakeLLM implements LLMClient {
    constructor(
      private chunks: string[],
      private assertAbortedSignal = false,
    ) {}

    async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
      expect(request.messages[0]?.content).toContain('Summarize');
      if (this.assertAbortedSignal) expect(request.signal.aborted).toBe(true);
      for (const chunk of this.chunks) yield { type: 'text', delta: chunk };
      yield { type: 'finish', reason: 'stop' };
    }
  }

  it('joins streamed chunks and truncates long tool outputs', async () => {
    const summarizer = createSummarizer(new FakeLLM(['part one', ' part two']), 'test-model');
    const long = 'L'.repeat(5_000);
    const summary = await summarizer([
      { role: 'user', content: long },
      { role: 'assistant', content: 'short' },
    ]);
    expect(summary).toBe('part one part two');
  });

  it('surfaces summarizer failures to the caller', async () => {
    class Failing implements LLMClient {
      async *stream(): AsyncGenerator<LLMChunk> {
        throw new Error('stream broke');
      }
    }
    const summarizer = createSummarizer(new Failing(), 'test-model');
    await expect(summarizer([{ role: 'user', content: 'hi' }])).rejects.toThrow('stream broke');
  });

  it('aborts the internal controller when the signal is already aborted', async () => {
    const summarizer = createSummarizer(new FakeLLM(['ok'], true), 'test-model');
    const controller = new AbortController();
    controller.abort();
    const summary = await summarizer([{ role: 'user', content: 'hi' }], controller.signal);
    expect(summary).toBe('ok');
  });

  it('wires a live abort signal into the summarizer request', async () => {
    const summarizer = createSummarizer(new FakeLLM(['ok']), 'test-model');
    const controller = new AbortController();
    const summary = await summarizer([{ role: 'user', content: 'hi' }], controller.signal);
    expect(summary).toBe('ok');
  });

  it('truncates oversized assistant content inside the kept window', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'assistant', content: 'a'.repeat(30_000) },
      { role: 'user', content: 'middle' },
      { role: 'user', content: 'recent' },
    ];
    // Nothing is droppable, so compaction degrades to shrinking in place; the
    // newest two messages stay intact while the oversized assistant shrinks.
    const result = await compactHistory(messages, {
      maxChars: 10_000,
      summarizer: async () => 'unused',
    });
    expect(result.summary).toContain('Context trimmed');
    expect(result.status).toBe('trimmed');
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeLessThanOrEqual(10_000);
    const kept = result.messages.find((message) => message.role === 'assistant')!;
    expect(kept.content).toContain('[message truncated]');
    expect(kept.content.length).toBeLessThan(30_000);
  });
});

describe('forced compaction (manual /compact)', () => {
  function bigHistory(): AgentMessage[] {
    const messages: AgentMessage[] = [system()];
    for (let index = 0; index < 20; index += 1) {
      messages.push({ role: 'user', content: `message-${index} ${'y'.repeat(2_000)}` });
    }
    return messages;
  }

  it('compacts a small history that fits the budget when forced', async () => {
    const messages = bigHistory();
    const result = await compactHistory(messages, {
      maxChars: 1_000_000,
      keepRecent: 4,
      force: true,
      summarizer: async (dropped) => `forced summary of ${dropped.length}`,
    });
    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(result.summary).toContain('forced summary of');
    expect(result.messages[1]?.content).toContain('<context-summary>');
    expect(result.messages.at(-1)?.content).toContain('message-19');
  });

  it('still refuses to drop anything when the kept window covers everything', async () => {
    const messages: AgentMessage[] = [system(), { role: 'user', content: 'only prompt' }];
    let calls = 0;
    const result = await compactHistory(messages, {
      maxChars: 1_000_000,
      keepRecent: 12,
      force: true,
      summarizer: async () => {
        calls += 1;
        return 'never called';
      },
    });
    expect(result.status).toBe('unchanged');
    expect(result.droppedMessages).toBe(0);
    expect(result.summary).toBeNull();
    expect(result.messages).toBe(messages);
    expect(calls).toBe(0);
  });

  it('does not compact when force is unset and the history fits', async () => {
    const messages = bigHistory();
    const result = await compactHistory(messages, {
      maxChars: 1_000_000,
      keepRecent: 4,
      summarizer: async () => 'should not run',
    });
    expect(result.status).toBe('unchanged');
    expect(result.droppedMessages).toBe(0);
    expect(result.summary).toBeNull();
    expect(result.messages).toBe(messages);
  });
});
