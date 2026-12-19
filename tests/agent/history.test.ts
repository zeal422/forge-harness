import { describe, expect, it } from 'vitest';
import { historyFromMessages } from '@/lib/agent/history';
import type { ChatMessage } from '@/lib/types';

function callRecord(
  overrides: Partial<ChatMessage['toolCalls'][number]> = {},
): ChatMessage['toolCalls'][number] {
  return {
    id: 'x',
    messageId: 'm1',
    tool: 'bash',
    args: { command: 'ls' },
    status: 'success',
    result: 'ok',
    data: null,
    durationMs: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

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

  it('redacts stored calls and context summaries when secrets are supplied', () => {
    const secret = 'historyrebuildsecret1';
    const messages = [
      message({
        id: 'u1',
        role: 'user',
        content: `<context-summary>\nsummary ${secret}\n</context-summary>`,
      }),
      message({
        id: 'a1',
        content: 'working',
        toolCalls: [
          callRecord({
            id: 'bash-1',
            tool: 'bash',
            args: { command: `echo ${secret}` },
            result: `ran ${secret}`,
          }),
          callRecord({
            id: 'read-plain',
            tool: 'read_file',
            args: { path: 'notes.txt' },
            result: `plain ${secret}`,
            data: { path: 'notes.txt', content: secret },
          }),
          callRecord({
            id: 'read-cred',
            tool: 'read_file',
            args: { path: '.env' },
            result: `cred ${secret}`,
            data: { path: '.env', content: secret },
          }),
        ],
      }),
    ];
    const history = historyFromMessages(messages, [secret]);
    const serialized = JSON.stringify(history);
    // Only the exempt ordinary read keeps the secret in its result.
    expect(serialized).not.toContain(`ran ${secret}`);
    expect(serialized).not.toContain(`cred ${secret}`);
    expect(serialized).not.toContain(`summary ${secret}`);
    expect(serialized).not.toContain(`echo ${secret}`);
    expect(serialized).toContain(`plain ${secret}`);
    expect(serialized).toContain('[redacted]');
    // Stored rows are untouched.
    expect(JSON.stringify(messages)).toContain(secret);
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
