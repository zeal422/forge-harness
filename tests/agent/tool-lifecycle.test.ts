import { describe, expect, it, vi } from 'vitest';
import { rejectToolCall } from '@/lib/agent/tool-lifecycle';

describe('rejectToolCall secret refresh', () => {
  it('treats an undefined refresh result as no secrets', () => {
    const emit = vi.fn();
    const deps = { emit } as never;
    const message = rejectToolCall(
      deps,
      false,
      'persist-1',
      'call-1',
      'inst-1',
      'bash',
      'error',
      'plain failure output',
      (() => undefined) as never,
    );
    expect(message).toMatchObject({
      role: 'tool',
      toolCallId: 'call-1',
      name: 'bash',
      content: 'plain failure output',
    });
    expect(message.toolCalls).toBeUndefined();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'tool_result', callId: 'call-1', status: 'error' }),
    );
  });

  it('survives a throwing secret refresh', () => {
    const deps = { emit: vi.fn() } as never;
    const message = rejectToolCall(
      deps,
      false,
      'persist-1',
      'call-1',
      'inst-1',
      'bash',
      'denied',
      'denied output',
      () => {
        throw new Error('refresh down');
      },
    );
    expect(message.content).toBe('denied output');
  });
});
