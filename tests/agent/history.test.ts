import { describe, expect, it } from 'vitest';
import { historyFromMessages } from '@/lib/agent/history';
import type { ChatMessage } from '@/lib/types';

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    sessionId: 's1',
    role: 'assistant',
    content: '',
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
    ...overrides,
  } as ChatMessage;
}

describe('historyFromMessages', () => {
  it('correlates duplicate provider call ids by their stored row ids', () => {
    // A provider emitting the same call id twice persists the second row
    // under a suffixed id; reconstruction must keep each result matched
    // to its own call on both sides of the history.
    const history = historyFromMessages([
      message({
        content: 'working',
        toolCalls: [
          {
            id: 'x',
            messageId: 'm1',
            tool: 'bash',
            args: { command: 'one' },
            status: 'success',
            result: 'result-one',
            data: null,
            durationMs: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'x#2',
            messageId: 'm1',
            tool: 'bash',
            args: { command: 'two' },
            status: 'success',
            result: 'result-two',
            data: null,
            durationMs: null,
            createdAt: '2026-01-01T00:00:00.001Z',
            updatedAt: '2026-01-01T00:00:00.001Z',
          },
        ],
      }),
    ]);
    expect(history).toHaveLength(3);
    expect(history[0]).toMatchObject({
      role: 'assistant',
      toolCalls: [
        { id: 'x', arguments: '{"command":"one"}' },
        { id: 'x#2', arguments: '{"command":"two"}' },
      ],
    });
    expect(history[1]).toMatchObject({ role: 'tool', toolCallId: 'x', content: 'result-one' });
    expect(history[2]).toMatchObject({ role: 'tool', toolCallId: 'x#2', content: 'result-two' });
  });

  it('drops empty assistant messages with no tool calls', () => {
    const history = historyFromMessages([
      message({ id: 'm1', content: '   ' }),
      message({ id: 'm2', content: 'kept' }),
    ]);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ role: 'assistant', content: 'kept' });
  });
});
