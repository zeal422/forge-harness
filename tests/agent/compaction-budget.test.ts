import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactSessionHistory } from '@/lib/agent/session-compact';
import { HarnessStore } from '@/lib/db';
import {
  compactHistory,
  contextSummaryContent,
  historyChars,
  type CompactionResult,
} from '@/lib/agent/compaction';
import type { AgentMessage } from '@/lib/agent/types';

function system(content = 'system prompt'): AgentMessage {
  return { role: 'system', content };
}

function user(content: string): AgentMessage {
  return { role: 'user', content };
}

describe('compactHistory budget contract', () => {
  it('rejects a huge first prompt that nothing can drop or trim', async () => {
    const messages = [system(), user('x'.repeat(50_000)), user('recent')];
    const summarizer = vi.fn(async () => 'summary');
    const result = await compactHistory(messages, { maxChars: 1000, summarizer });
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') {
      expect(result.reason).toBe('trim-over-budget');
      expect(result.droppedMessages).toBe(0);
      expect(result.trimmedMessages).toBe(0);
    }
    expect(result.summary).toBeNull();
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeGreaterThan(1000);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it('rejects before summarizing when a huge user message sits in the kept tail', async () => {
    const messages = [system()];
    for (let index = 0; index < 14; index += 1) messages.push(user(`old-${index} `));
    messages.push(user('y'.repeat(200_000)), user('recent'));
    const summarizer = vi.fn(async () => 'summary');
    const result = await compactHistory(messages, { maxChars: 160_000, summarizer });
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') {
      expect(result.reason).toBe('preflight-over-budget');
      expect(result.droppedMessages).toBe(4);
      expect(result.trimmedMessages).toBe(0);
    }
    expect(result.summary).toBeNull();
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(summarizer).not.toHaveBeenCalled();
  });

  it('rejects huge tool-call arguments in the kept tail without rewriting them', async () => {
    const args = 'a'.repeat(200_000);
    const assistant: AgentMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call-big', name: 'bash', arguments: args }],
    };
    const messages: AgentMessage[] = [
      system(),
      user('old-1'),
      user('old-2'),
      user('old-3'),
      assistant,
      { role: 'tool', toolCallId: 'call-big', name: 'bash', content: 'done' },
      user('recent'),
    ];
    const summarizer = vi.fn(async () => 'summary');
    const result = await compactHistory(messages, {
      maxChars: 100_000,
      keepRecent: 3,
      summarizer,
    });
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') expect(result.reason).toBe('preflight-over-budget');
    expect(summarizer).not.toHaveBeenCalled();
    const keptAssistant = result.messages.find((message) => message.role === 'assistant');
    expect(keptAssistant?.toolCalls?.[0]?.arguments).toBe(args);
    expect(keptAssistant?.toolCalls?.[0]?.id).toBe('call-big');
    const keptTool = result.messages.find((message) => message.role === 'tool');
    expect(keptTool?.toolCallId).toBe('call-big');
  });

  it('reports trimmed counts from the discarded preflight skeleton', async () => {
    const messages: AgentMessage[] = [
      system(),
      user('x'.repeat(100)),
      user('x'.repeat(100)),
      user('x'.repeat(100)),
      { role: 'assistant', content: 'a'.repeat(30_000) },
      { role: 'assistant', content: 'b'.repeat(30_000) },
      user('tail-1'),
      user('tail-2'),
    ];
    const summarizer = vi.fn(async () => 'summary');
    const result = await compactHistory(messages, {
      maxChars: 10_000,
      keepRecent: 4,
      summarizer,
    });
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') {
      expect(result.reason).toBe('preflight-over-budget');
      expect(result.droppedMessages).toBe(3);
      expect(result.trimmedMessages).toBe(2);
    }
    expect(result.summary).toBeNull();
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.messages[2]?.content).toContain('[message truncated]');
    expect(summarizer).not.toHaveBeenCalled();
  });

  it('does not claim a fit when partial trimming still leaves history over budget', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'assistant', content: 'a'.repeat(30_000) },
      user('u'.repeat(50_000)),
      user('recent'),
      user('recent-2'),
    ];
    const result = await compactHistory(messages, {
      maxChars: 20_000,
      summarizer: async () => 'summary',
    });
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') {
      expect(result.reason).toBe('trim-over-budget');
      expect(result.droppedMessages).toBe(0);
      expect(result.trimmedMessages).toBe(1);
    }
    expect(result.summary).toBeNull();
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeGreaterThan(20_000);
  });

  it('rejects after summary insertion and counts only the final candidate trimming', async () => {
    const messages: AgentMessage[] = [
      system(),
      user('x'.repeat(100)),
      user('x'.repeat(100)),
      user('x'.repeat(100)),
      { role: 'assistant', content: 'a'.repeat(20_000) },
      { role: 'assistant', content: 'b'.repeat(20_000) },
      user('tail-1'),
      user('tail-2'),
    ];
    const summarizer = vi.fn(async () => 'S'.repeat(20_000));
    const result = await compactHistory(messages, {
      maxChars: 20_000,
      keepRecent: 4,
      summarizer,
    });
    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') {
      expect(result.reason).toBe('post-summary-over-budget');
      expect(result.droppedMessages).toBe(3);
      // The final candidate trimmed both assistants. Accumulating the
      // discarded preflight skeleton would report 4.
      expect(result.trimmedMessages).toBe(2);
    }
    expect(result.summary).toBeNull();
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeGreaterThan(20_000);
  });

  it('compacts successfully with a realistic budget and preserves retained content', async () => {
    const messages: AgentMessage[] = [system()];
    for (let index = 0; index < 5; index += 1) {
      messages.push(user(`old-${index} ${'x'.repeat(4_000)}`));
    }
    messages.push(
      {
        role: 'assistant',
        content: 'keep me',
        toolCalls: [{ id: 'c9', name: 'read_file', arguments: '{"path":"a.txt"}' }],
      },
      { role: 'tool', toolCallId: 'c9', name: 'read_file', content: 'result-body' },
      user('exact user words'),
      user('latest'),
    );
    const result = await compactHistory(messages, {
      maxChars: 20_000,
      keepRecent: 4,
      summarizer: async () => 'short summary',
    });
    expect(result.status).toBe('compacted');
    expect(result.droppedMessages).toBe(5);
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeLessThanOrEqual(20_000);
    expect(result.messages[1]?.content).toBe(contextSummaryContent('short summary'));
    const kept = result.messages.slice(2);
    expect(kept.map((message) => message.role)).toEqual(['assistant', 'tool', 'user', 'user']);
    expect(kept[0]?.toolCalls?.[0]?.arguments).toBe('{"path":"a.txt"}');
    expect(kept[0]?.toolCalls?.[0]?.id).toBe('c9');
    expect(kept[1]?.toolCallId).toBe('c9');
    expect(kept[2]?.content).toBe('exact user words');
  });

  it('renders the empty-summary wrapper used as the preflight floor', () => {
    expect(contextSummaryContent('')).toBe(
      '<context-summary>\n\n</context-summary>\n\n(Earlier messages were compacted into this summary. Continue the task from here.)',
    );
    expect(contextSummaryContent('  hi  ')).toContain('<context-summary>\nhi\n</context-summary>');
  });

  it('returns trimmed only when trimming alone brings history within budget', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'assistant', content: 'a'.repeat(30_000) },
      user('middle'),
      user('recent'),
    ];
    const result: CompactionResult = await compactHistory(messages, {
      maxChars: 10_000,
      summarizer: async () => 'unused',
    });
    expect(result.status).toBe('trimmed');
    if (result.status === 'trimmed') expect(result.trimmedMessages).toBe(1);
    expect(result.summary).toContain('Context trimmed');
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.charsAfter).toBeLessThanOrEqual(10_000);
  });

  it('never grows a message that sits just over its trim cap', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'assistant', content: 'a'.repeat(8001) },
      user('u'.repeat(300)),
      user('last-1'),
      user('last-2'),
    ];
    const before = historyChars(messages);
    const result = await compactHistory(messages, {
      maxChars: 8200,
      summarizer: async () => 'unused',
    });
    // Trimming the 8001-char assistant to the 8000 cap (marker included)
    // still leaves this history over budget, but it must shrink, not grow.
    expect(result.status).toBe('over-budget');
    if (result.status === 'over-budget') {
      expect(result.reason).toBe('trim-over-budget');
      expect(result.trimmedMessages).toBe(1);
    }
    expect(result.messages[1]?.content.length).toBe(8000);
    expect(result.charsAfter).toBeLessThan(before);
  });

  it('trims the largest saving first so a fitting tool trim spares the assistant', async () => {
    const messages: AgentMessage[] = [
      system(),
      { role: 'assistant', content: 'a'.repeat(8001) },
      { role: 'tool', toolCallId: 'c1', name: 'bash', content: 't'.repeat(50_000) },
      user('hi'),
      user('next'),
    ];
    const result = await compactHistory(messages, {
      maxChars: 15_000,
      summarizer: async () => 'unused',
    });
    expect(result.status).toBe('trimmed');
    if (result.status === 'trimmed') expect(result.trimmedMessages).toBe(1);
    expect(result.messages[1]?.content).toBe('a'.repeat(8001));
    expect(result.messages[2]?.content.length).toBe(2000);
    expect(result.charsAfter).toBeLessThanOrEqual(15_000);
  });

  it('never lets force bypass the final budget check', async () => {
    const messages = [system(), user('x'.repeat(5_000))];
    const result = await compactHistory(messages, {
      maxChars: 1000,
      keepRecent: 50,
      force: true,
      summarizer: async () => 'summary',
    });
    expect(result.status).toBe('over-budget');
    expect(result.summary).toBeNull();
  });

  it('does not mask an abort during summarization as a successful compaction', async () => {
    const build = (): AgentMessage[] => {
      const messages: AgentMessage[] = [system()];
      for (let index = 0; index < 15; index += 1) {
        messages.push(user(`old-${index} ${'x'.repeat(500)}`));
      }
      messages.push(user('continue'));
      return messages;
    };

    const throwing = new AbortController();
    await expect(
      compactHistory(build(), {
        maxChars: 7000,
        signal: throwing.signal,
        summarizer: async () => {
          throwing.abort();
          throw new Error('aborted by user');
        },
      }),
    ).rejects.toThrow('aborted by user');

    const returning = new AbortController();
    await expect(
      compactHistory(build(), {
        maxChars: 7000,
        signal: returning.signal,
        summarizer: async () => {
          returning.abort();
          return 'normal summary';
        },
      }),
    ).rejects.toThrow('Compaction aborted.');

    const preAborted = new AbortController();
    preAborted.abort();
    const summarizer = vi.fn(async () => 'never called');
    await expect(
      compactHistory(build(), { maxChars: 7000, signal: preAborted.signal, summarizer }),
    ).rejects.toThrow('Compaction aborted.');
    expect(summarizer).not.toHaveBeenCalled();
  });

  it('validates maxChars and keepRecent at the boundary', async () => {
    const messages = [system(), user('hello')];
    const summarizer = async () => 'summary';
    for (const maxChars of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
      await expect(
        compactHistory(messages, { maxChars: maxChars as never, summarizer }),
      ).rejects.toThrow(RangeError);
    }
    for (const keepRecent of [0, -1, 1.5, Number.NaN]) {
      await expect(compactHistory(messages, { keepRecent, summarizer })).rejects.toThrow(
        RangeError,
      );
    }
    await expect(compactHistory(messages, { maxChars: null as never, summarizer })).rejects.toThrow(
      RangeError,
    );
    await expect(
      compactHistory(messages, { keepRecent: null as never, summarizer }),
    ).rejects.toThrow(RangeError);
    const zero = await compactHistory(messages, { maxChars: 0, summarizer });
    expect(zero.status).toBe('over-budget');
  });
});

describe('manual compaction provider-creation errors', () => {
  it('redacts a credential rotated away during provider creation', async () => {
    const secretA = 'creationrotatedsecretA9';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secretA;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-compact-create-'));
    const store = new HarnessStore(path.join(dir, 'test.db'));
    try {
      const session = store.createSession();
      store.appendMessage(session.id, 'user', 'original prompt');
      for (let index = 0; index < 15; index += 1) {
        store.appendMessage(session.id, 'user', `old-${index} ${'v'.repeat(400)}`);
      }
      const result = await compactSessionHistory({
        sessionId: session.id,
        store,
        workspace: dir,
        llmFactory: async () => {
          process.env.FORGE_ACCESS_TOKEN = 'creationrotatedsecretB9';
          throw new Error(`provider failed with ${secretA}`);
        },
      });
      expect(result).toMatchObject({ ok: false, reason: 'error' });
      expect(result.error).not.toContain(secretA);
      expect(result.error).toContain('[redacted]');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('replay-state accounting', () => {
  it('counts reasoningContent toward the budget even when visible text is tiny', async () => {
    const messages: AgentMessage[] = [
      system(),
      user('hi'),
      { role: 'assistant', content: 'ok', reasoningContent: 'r'.repeat(500) },
    ];
    expect(historyChars(messages)).toBeGreaterThan(500);
    const summarizer = vi.fn(async () => 'summary');
    const result = await compactHistory(messages, { maxChars: 100, keepRecent: 2, summarizer });
    // Reasoning is never trimmed or edited; with nothing droppable the only
    // protocol-preserving outcome is over-budget.
    expect(result.status).toBe('over-budget');
    expect(result.charsAfter).toBeGreaterThan(100);
    expect(result.charsAfter).toBe(historyChars(result.messages));
    expect(result.messages.at(-1)?.reasoningContent).toBe('r'.repeat(500));
  });

  it('brings a reasoning-heavy history under budget by dropping older turns whole', async () => {
    const messages: AgentMessage[] = [
      system(),
      user('old question'),
      { role: 'assistant', content: 'old answer', reasoningContent: 'r'.repeat(5_000) },
      user('recent question'),
      { role: 'assistant', content: 'recent answer' },
      user('latest question'),
    ];
    const summarizer = vi.fn(async () => 'summary');
    const result = await compactHistory(messages, { maxChars: 1000, keepRecent: 2, summarizer });
    expect(result.status).toBe('compacted');
    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(historyChars(result.messages)).toBeLessThanOrEqual(1000);
    expect(result.messages.some((m) => m.reasoningContent)).toBe(false);
  });

  it('counts thinking blocks and Responses output items at serialized length', () => {
    const messages: AgentMessage[] = [
      system(),
      {
        role: 'assistant',
        content: '',
        thinkingBlocks: [
          {
            type: 'thinking',
            thinking: 't'.repeat(40),
            signature: 's'.repeat(10),
            afterBlocks: 0,
            prefixHash: 'h'.repeat(12),
          },
          { type: 'redacted_thinking', data: 'd'.repeat(30), afterBlocks: 1 },
        ],
        responsesOutput: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'e'.repeat(60) }],
      },
    ];
    const base = historyChars([system(), { role: 'assistant', content: '' }]);
    expect(historyChars(messages)).toBe(
      base + 40 + 10 + 12 + 30 + JSON.stringify(messages[1]!.responsesOutput![0]).length,
    );
  });

  it('counts a thinking block that carries no prefix hash', () => {
    const messages: AgentMessage[] = [
      system(),
      {
        role: 'assistant',
        content: 'ab',
        thinkingBlocks: [{ type: 'thinking', thinking: 'xyz', signature: 'w', afterBlocks: 0 }],
      },
    ];
    const base = historyChars([system(), { role: 'assistant', content: '' }]);
    expect(historyChars(messages)).toBe(base + 2 + 3 + 1);
  });

  it('falls back when the summarizer returns only whitespace', async () => {
    const messages: AgentMessage[] = [system(), user('first prompt')];
    for (let index = 0; index < 14; index += 1) {
      messages.push(user(`old-${index} ${'x'.repeat(4_000)}`));
    }
    messages.push(user('recent one'), user('recent two'));
    const result = await compactHistory(messages, {
      maxChars: 20_000,
      keepRecent: 2,
      summarizer: async () => '   \n\t  ',
    });
    expect(result.status).toBe('compacted');
    expect(result.summary).toContain('Older context omitted');
    expect(result.messages[1]?.content).toContain('Older context omitted');
  });
});
