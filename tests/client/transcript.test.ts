import { describe, expect, it } from 'vitest';
import type { ApprovalRequest, ChatMessage, QuestionRequest, ToolCallRecord } from '@/lib/types';
import {
  composerImagesToMeta,
  formatCompactChars,
  hydratePending,
  nowIso,
  patchMessage,
  patchToolCall,
} from '@/lib/client/transcript';

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    sessionId: 's1',
    role: 'assistant',
    content: 'hello',
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
    ...overrides,
  };
}

function toolCall(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: 'c1',
    toolCallInstanceId: 'c1',
    messageId: 'm1',
    tool: 'bash',
    args: { command: 'ls' },
    status: 'running',
    result: null,
    data: null,
    durationMs: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('transcript helpers', () => {
  it('formats compact character counts', () => {
    expect(formatCompactChars(999)).toBe('999 chars');
    expect(formatCompactChars(1000)).toBe('1k chars');
    expect(formatCompactChars(15_400)).toBe('15k chars');
  });

  it('converts composer images to message metadata', () => {
    expect(
      composerImagesToMeta([
        { mediaType: 'image/png', data: 'aaa' },
        { mediaType: 'image/jpeg', data: 'bbb' },
      ]),
    ).toEqual([
      { mediaType: 'image/png', data: 'aaa' },
      { mediaType: 'image/jpeg', data: 'bbb' },
    ]);
  });

  it('returns an ISO timestamp', () => {
    expect(nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('patches a message by id and keeps the array identity when nothing matches', () => {
    const messages = [message({ id: 'a', content: 'one' }), message({ id: 'b', content: 'two' })];
    const patched = patchMessage(messages, 'b', (item) => ({ ...item, content: 'two!' }));
    expect(patched[1]!.content).toBe('two!');
    expect(messages[1]!.content).toBe('two');
    expect(patchMessage(messages, 'missing', (item) => ({ ...item, content: 'x' }))).toBe(messages);
  });

  it('falls back to the last assistant message only for a null id', () => {
    const messages = [
      message({ id: 'u', role: 'user', content: 'question' }),
      message({ id: 'a1', content: 'first' }),
      message({ id: 'a2', content: 'second' }),
    ];
    const patched = patchMessage(messages, null, (item) => ({ ...item, content: 'streamed' }));
    expect(patched[2]!.content).toBe('streamed');
    expect(patched[1]!.content).toBe('first');
  });

  it('returns the same array when a null id has no assistant target', () => {
    const messages = [message({ id: 'u', role: 'user' })];
    expect(patchMessage(messages, null, (item) => item)).toBe(messages);
  });

  it('patches a tool call inside its message', () => {
    const messages = [message({ toolCalls: [toolCall()] })];
    const patched = patchToolCall(messages, 'c1', (call) => ({
      ...call,
      status: 'success',
      result: 'ok',
    }));
    expect(patched[0]!.toolCalls[0]!.status).toBe('success');
    expect(messages[0]!.toolCalls[0]!.status).toBe('running');
    expect(patchToolCall(messages, 'missing', (call) => call)).toBe(messages);
  });

  it('leaves sibling tool calls untouched when patching a later call', () => {
    const first = toolCall({ id: 'c1', toolCallInstanceId: 'c1' });
    const second = toolCall({ id: 'c2', toolCallInstanceId: 'c2' });
    const messages = [message({ toolCalls: [first, second] })];
    const patched = patchToolCall(messages, 'c2', (call) => ({ ...call, status: 'success' }));
    expect(patched[0]!.toolCalls[0]).toBe(first);
    expect(patched[0]!.toolCalls[1]).toMatchObject({ id: 'c2', status: 'success' });
  });

  it('hydrates pending approvals and questions keyed by toolCallInstanceId', () => {
    const approval: ApprovalRequest = {
      callId: 'a1',
      interactionId: 'int-a1',
      toolCallInstanceId: 'inst-a1',
      tool: 'bash',
      args: {},
      reason: 'runs a command',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const question: QuestionRequest = {
      callId: 'q1',
      interactionId: 'int-q1',
      toolCallInstanceId: 'inst-q1',
      question: 'Which file?',
      options: ['a', 'b'],
      optionIds: ['oid-a', 'oid-b'],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const hydrated = hydratePending({ approvals: [approval], questions: [question] });
    expect(hydrated).toEqual({
      approvals: { 'inst-a1': approval },
      questions: { 'inst-q1': question },
    });
    expect(hydrated.questions['inst-q1']?.optionIds).toEqual(['oid-a', 'oid-b']);
    expect(hydratePending()).toEqual({ approvals: {}, questions: {} });
  });
});
