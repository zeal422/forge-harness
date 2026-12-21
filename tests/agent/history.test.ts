import { describe, expect, it } from 'vitest';
import { historyFromMessages, providerSafeToolIds } from '@/lib/agent/history';
import type { ChatMessage } from '@/lib/types';

function callRecord(
  overrides: Partial<ChatMessage['toolCalls'][number]> = {},
): ChatMessage['toolCalls'][number] {
  return {
    id: 'x',
    toolCallInstanceId: overrides.toolCallInstanceId ?? overrides.id ?? 'x',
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
            toolCallInstanceId: 'x',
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
            toolCallInstanceId: 'x#2',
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
        { id: 'x_2', arguments: '{"command":"two"}' },
      ],
    });
    expect(history[1]).toMatchObject({ role: 'tool', toolCallId: 'x', content: 'result-one' });
    expect(history[2]).toMatchObject({ role: 'tool', toolCallId: 'x_2', content: 'result-two' });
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
  it('redacts ordinary bodies and masks only assistant/context tails', () => {
    const secret = 'historytailsecret99';
    const messages = [
      message({ id: 'u1', role: 'user', content: `use ${secret} http://redis:6379` }),
      message({ id: 'a1', role: 'assistant', content: 'note https://user:1234' }),
      message({
        id: 'u2',
        role: 'user',
        content: '<context-summary>\nnote https://user:1234\n</context-summary>',
      }),
    ];
    const history = historyFromMessages(messages, [secret]);
    expect(history[0]!.content).not.toContain(secret);
    expect(history[0]!.content).toContain('http://redis:6379');
    expect(history[1]!.content).toBe('note [redacted]');
    expect(history[2]!.content).toContain('note [redacted]');
    expect(JSON.stringify(messages)).toContain('https://user:1234');
  });

  it('remaps colliding normalized provider ids deterministically', () => {
    const history = historyFromMessages([
      message({
        content: 'working',
        toolCalls: [
          callRecord({ id: 'x', result: 'one' }),
          callRecord({ id: 'x#2', result: 'two' }),
          callRecord({ id: 'x_2', result: 'three' }),
        ],
      }),
    ]);
    const assistant = history[0]!;
    const ids = assistant.toolCalls!.map((call) => call.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).toEqual(['x', 'x_2', 'x_2_2']);
    expect(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id))).toBe(true);
    expect(history.slice(1).map((entry) => entry.toolCallId)).toEqual(ids);
    expect(history.slice(1).map((entry) => entry.content)).toEqual(['one', 'two', 'three']);
  });
  it('falls back to call for empty instance ids and records missing results', () => {
    const legacy = callRecord({ id: '', toolCallInstanceId: '', result: null, status: 'success' });
    const history = historyFromMessages([message({ content: 'x', toolCalls: [legacy] })]);
    expect(history[0]!.toolCalls![0]!.id).toBe('call');
    expect(history[1]!.content).toBe('No result recorded.');
  });

  it('uses the row id when a legacy record lacks toolCallInstanceId', () => {
    const legacy = { ...callRecord({ id: 'legacy-1' }) } as Record<string, unknown>;
    delete legacy.toolCallInstanceId;
    const history = historyFromMessages([message({ content: 'x', toolCalls: [legacy as never] })]);
    expect(history[0]!.toolCalls![0]!.id).toBe('legacy-1');
    expect(history[1]!.toolCallId).toBe('legacy-1');
  });
});

describe('providerSafeToolIds', () => {
  it('dedupes repeated instance ids and falls back for empty ids', () => {
    const mapped = providerSafeToolIds(['a', 'a', '', 'a#1', 'a_1']);
    expect(mapped.get('a')).toBe('a');
    expect(mapped.get('')).toBe('call');
    expect(mapped.get('a#1')).toBe('a_1');
    expect(mapped.get('a_1')).toBe('a_1_2');
    expect(mapped.size).toBe(4);
  });
});
