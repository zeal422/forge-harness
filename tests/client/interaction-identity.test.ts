import { describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCallRecord } from '@/lib/types';
import { applyRunEvent, INITIAL_RUN_UI, type RunUiState } from '@/lib/client/run-events';
import { hydratePending } from '@/lib/client/transcript';

function state(overrides: Partial<RunUiState> = {}): RunUiState {
  return { ...INITIAL_RUN_UI, ...overrides };
}

function assistant(id = 'a1', content = ''): ChatMessage {
  return {
    id,
    sessionId: '',
    role: 'assistant',
    content,
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
}

function runningCall(id = 'c1', instanceId = id): ToolCallRecord {
  return {
    id,
    toolCallInstanceId: instanceId,
    messageId: 'a1',
    tool: 'bash',
    args: {},
    status: 'running',
    result: null,
    data: null,
    durationMs: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('tool call instance identity in run events', () => {
  it('records tool calls and patches their results by instance id', () => {
    const withMessage = state({ messages: [assistant('a1', 'working')] });
    const called = applyRunEvent(withMessage, {
      type: 'tool_call',
      callId: 'c1',
      toolCallInstanceId: 'inst-c1',
      messageId: 'a1',
      tool: 'bash',
      args: { command: 'ls' },
      risk: 'read',
    });
    expect(called.messages[0]!.toolCalls[0]!.status).toBe('running');
    expect(called.messages[0]!.toolCalls[0]!.toolCallInstanceId).toBe('inst-c1');
    const result = applyRunEvent(called, {
      type: 'tool_result',
      callId: 'c1',
      toolCallInstanceId: 'inst-c1',
      tool: 'bash',
      status: 'success',
      output: 'file',
      durationMs: 4,
    });
    expect(result.messages[0]!.toolCalls[0]!.status).toBe('success');
    expect(result.run.toolCalls).toBe(1);
    expect(result.workspaceVersion).toBe(1);
  });

  it('keeps duplicate provider call ids distinct by instance id', () => {
    const withMessage = state({ messages: [assistant('a1', 'working')] });
    let next = applyRunEvent(withMessage, {
      type: 'tool_call',
      callId: 'shared',
      toolCallInstanceId: 'shared',
      messageId: 'a1',
      tool: 'bash',
      args: { command: 'one' },
      risk: 'read',
    });
    next = applyRunEvent(next, {
      type: 'tool_call',
      callId: 'shared',
      toolCallInstanceId: 'shared#2',
      messageId: 'a1',
      tool: 'bash',
      args: { command: 'two' },
      risk: 'read',
    });
    next = applyRunEvent(next, {
      type: 'tool_result',
      callId: 'shared',
      toolCallInstanceId: 'shared',
      tool: 'bash',
      status: 'success',
      output: 'first',
      durationMs: 1,
    });
    const calls = next.messages[0]!.toolCalls;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ status: 'success', result: 'first' });
    // The second duplicate keeps its own running state and no result.
    expect(calls[1]).toMatchObject({ status: 'running', result: null });
  });

  it('tracks approvals by instance id from request through resolution', () => {
    const withCall = state({
      messages: [{ ...assistant('a1'), toolCalls: [runningCall('c1', 'inst-c1')] }],
    });
    const requested = applyRunEvent(withCall, {
      type: 'approval_required',
      callId: 'c1',
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-c1',
      tool: 'bash',
      args: {},
      reason: 'danger',
    });
    expect(requested.approvals['inst-c1']).toMatchObject({
      callId: 'c1',
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-c1',
    });
    expect(requested.messages[0]!.toolCalls[0]!.status).toBe('awaiting_approval');
    const resolved = applyRunEvent(requested, {
      type: 'approval_resolved',
      callId: 'c1',
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-c1',
      decision: 'allow',
    });
    expect(resolved.approvals).toEqual({});
  });

  it('leaves a newer pending interaction when a stale terminal event arrives', () => {
    const withCall = state({
      messages: [{ ...assistant('a1'), toolCalls: [runningCall('c1', 'inst-c1')] }],
    });
    let next = applyRunEvent(withCall, {
      type: 'approval_required',
      callId: 'c1',
      interactionId: 'int-old',
      toolCallInstanceId: 'inst-c1',
      tool: 'bash',
      args: {},
      reason: 'first',
    });
    next = applyRunEvent(next, {
      type: 'approval_required',
      callId: 'c1',
      interactionId: 'int-new',
      toolCallInstanceId: 'inst-c1',
      tool: 'bash',
      args: {},
      reason: 'second',
    });
    const stale = applyRunEvent(next, {
      type: 'approval_resolved',
      callId: 'c1',
      interactionId: 'int-old',
      toolCallInstanceId: 'inst-c1',
      decision: 'deny',
    });
    expect(stale.approvals['inst-c1']).toMatchObject({ interactionId: 'int-new' });
  });

  it('tracks questions by instance id from request through answer', () => {
    const asked = applyRunEvent(
      state({ messages: [{ ...assistant('a1'), toolCalls: [runningCall('c1', 'inst-c1')] }] }),
      {
        type: 'question',
        callId: 'c1',
        interactionId: 'int-q1',
        toolCallInstanceId: 'inst-c1',
        question: 'Which?',
        options: ['a', 'b'],
      },
    );
    expect(asked.questions['inst-c1']).toMatchObject({ interactionId: 'int-q1' });
    expect(asked.messages[0]!.toolCalls[0]!.status).toBe('waiting');
    const answered = applyRunEvent(asked, {
      type: 'question_answered',
      callId: 'c1',
      interactionId: 'int-q1',
      toolCallInstanceId: 'inst-c1',
      answer: 'a',
    });
    expect(answered.questions).toEqual({});
  });

  it('routes setup logs separately from tool instance logs', () => {
    let next = applyRunEvent(state(), {
      type: 'subagent_log',
      callId: 'setup',
      message: 'setup line',
    });
    next = applyRunEvent(next, {
      type: 'subagent_log',
      callId: 'c1',
      toolCallInstanceId: 'setup',
      message: 'tool line',
    });
    expect(next.setupLogs).toEqual(['setup line']);
    expect(next.subagentLogs.setup).toEqual(['tool line']);
  });

  it('hydrates pending interactions keyed by toolCallInstanceId', () => {
    const hydrated = hydratePending({
      approvals: [
        {
          callId: 'shared',
          interactionId: 'int-2',
          toolCallInstanceId: 'shared#2',
          tool: 'bash',
          args: {},
          reason: 'r',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      questions: [],
    });
    expect(Object.keys(hydrated.approvals)).toEqual(['shared#2']);
    expect(hydrated.approvals['shared#2']!.callId).toBe('shared');
  });

  it('patches the matching card in a protocol-ordered stream', () => {
    let next = applyRunEvent(state(), { type: 'assistant_start', messageId: 'a1', turn: 1 });
    next = applyRunEvent(next, {
      type: 'tool_call',
      callId: 'prov-1',
      toolCallInstanceId: 'inst-1',
      messageId: 'a1',
      tool: 'bash',
      args: { command: 'ls' },
      risk: 'execute',
    });
    next = applyRunEvent(next, {
      type: 'approval_required',
      callId: 'prov-1',
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-1',
      tool: 'bash',
      args: { command: 'ls' },
      reason: 'needs approval',
    });
    expect(next.messages[0]!.toolCalls[0]!.status).toBe('awaiting_approval');
    expect(next.approvals['inst-1']).toMatchObject({ callId: 'prov-1', interactionId: 'int-1' });
  });
});
