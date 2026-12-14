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
  it('drops empty assistant messages with no tool calls', () => {
    const history = historyFromMessages([
      message({ id: 'm1', content: '   ' }),
      message({ id: 'm2', content: 'kept' }),
    ]);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ role: 'assistant', content: 'kept' });
  });
});
