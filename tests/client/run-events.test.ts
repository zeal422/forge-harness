import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@/lib/agent/types';
import type { ChatMessage, ToolCallRecord } from '@/lib/types';
import {
  applyRunEvent,
  INITIAL_RUN_UI,
  pollingErrorPersisted,
  type RunUiState,
} from '@/lib/client/run-events';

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

function user(id = 'u1', content = 'prompt'): ChatMessage {
  return {
    id,
    sessionId: '',
    role: 'user',
    content,
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
}

function runningCall(id = 'c1'): ToolCallRecord {
  return {
    id,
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

describe('applyRunEvent', () => {
  it('marks the run running and records turn progress', () => {
    const started = applyRunEvent(state(), {
      type: 'run_started',
      runId: 'r',
      sessionId: 's',
      model: 'm',
      permissionMode: 'default',
    });
    expect(started.run.status).toBe('running');
    const turned = applyRunEvent(started, { type: 'turn_started', turn: 2, maxTurns: 8 });
    expect(turned.run.turn).toBe(2);
    expect(turned.run.maxTurns).toBe(8);
  });

  it('appends an assistant message and streams text into it', () => {
    const started = applyRunEvent(state(), {
      type: 'assistant_start',
      messageId: 'a1',
      turn: 1,
    });
    expect(started.streamingId).toBe('a1');
    expect(started.messages).toHaveLength(1);
    const streamed = applyRunEvent(started, { type: 'text_delta', messageId: 'a1', delta: 'hi' });
    expect(streamed.messages[0]!.content).toBe('hi');
    const ended = applyRunEvent(streamed, {
      type: 'assistant_end',
      messageId: 'a1',
      content: 'hi there',
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    });
    expect(ended.messages[0]!.content).toBe('hi there');
    expect(ended.messages[0]!.meta.usage).toEqual({
      promptTokens: 1,
      completionTokens: 2,
      totalTokens: 3,
    });
  });

  it('records tool calls and patches their results', () => {
    const withMessage = state({ messages: [assistant('a1', 'working')] });
    const called = applyRunEvent(withMessage, {
      type: 'tool_call',
      callId: 'c1',
      messageId: 'a1',
      tool: 'bash',
      args: { command: 'ls' },
      risk: 'read',
    });
    expect(called.messages[0]!.toolCalls[0]!.status).toBe('running');
    const result = applyRunEvent(called, {
      type: 'tool_result',
      callId: 'c1',
      tool: 'bash',
      status: 'success',
      output: 'file',
      durationMs: 4,
    });
    expect(result.messages[0]!.toolCalls[0]!.status).toBe('success');
    expect(result.run.toolCalls).toBe(1);
    expect(result.workspaceVersion).toBe(1);
  });

  it('tracks approvals from request through resolution', () => {
    const withCall = state({ messages: [{ ...assistant('a1'), toolCalls: [runningCall()] }] });
    const requested = applyRunEvent(withCall, {
      type: 'approval_required',
      callId: 'c1',
      tool: 'bash',
      args: {},
      reason: 'danger',
    });
    expect(requested.approvals.c1).toBeDefined();
    expect(requested.messages[0]!.toolCalls[0]!.status).toBe('awaiting_approval');
    const resolved = applyRunEvent(requested, {
      type: 'approval_resolved',
      callId: 'c1',
      decision: 'allow',
    });
    expect(resolved.approvals).toEqual({});
  });

  it('replaces the optimistic local copy of a steering message', () => {
    const optimistic = {
      id: 'local-1',
      sessionId: '',
      role: 'user' as const,
      content: 'steer',
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    };
    const replaced = applyRunEvent(state({ messages: [optimistic] }), {
      type: 'user_message',
      messageId: 'server-1',
      content: 'steer',
    });
    expect(replaced.messages).toHaveLength(1);
    expect(replaced.messages[0]!.id).toBe('server-1');
  });

  it('keeps earlier messages untouched when replacing an optimistic copy later in the list', () => {
    const first = assistant('a1', 'first');
    const optimistic: ChatMessage = {
      id: 'local-9',
      sessionId: '',
      role: 'user',
      content: 'steer',
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    };
    const replaced = applyRunEvent(state({ messages: [first, optimistic] }), {
      type: 'user_message',
      messageId: 'server-9',
      content: 'steer',
    });
    expect(replaced.messages[0]).toBe(first);
    expect(replaced.messages[1]!.id).toBe('server-9');
  });

  it('appends a user message when no local copy matches', () => {
    const appended = applyRunEvent(state(), {
      type: 'user_message',
      messageId: null,
      content: 'background result',
      synthetic: true,
    });
    expect(appended.messages).toHaveLength(1);
    expect(appended.messages[0]!.id.startsWith('local-')).toBe(true);
  });

  it('tracks questions from request through answer', () => {
    const asked = applyRunEvent(
      state({ messages: [{ ...assistant('a1'), toolCalls: [runningCall()] }] }),
      {
        type: 'question',
        callId: 'c1',
        question: 'Which?',
        options: ['a', 'b'],
      },
    );
    expect(asked.questions.c1).toBeDefined();
    expect(asked.messages[0]!.toolCalls[0]!.status).toBe('waiting');
    const answered = applyRunEvent(asked, { type: 'question_answered', callId: 'c1', answer: 'a' });
    expect(answered.questions).toEqual({});
  });

  it('handles todos, usage, compaction and subagent logs', () => {
    const todos = [{ id: 't1', content: 'do it', status: 'pending' as const }];
    const withTodos = applyRunEvent(state(), { type: 'todo_update', todos });
    expect(withTodos.todos).toBe(todos);
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    const withUsage = applyRunEvent(withTodos, { type: 'usage', usage, cumulative: usage });
    expect(withUsage.run.usage).toBe(usage);
    const compacted = applyRunEvent(withUsage, {
      type: 'compaction',
      droppedMessages: 3,
      summary: 's',
    });
    expect(compacted.run.compaction).toBe('s');
    const logged = applyRunEvent(compacted, {
      type: 'subagent_log',
      callId: 'c1',
      message: 'line',
    });
    expect(logged.subagentLogs.c1).toEqual(['line']);
  });

  it('maps terminal run states and max-turns messaging', () => {
    const completed = applyRunEvent(state(), {
      type: 'run_completed',
      status: 'completed',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(completed.run.status).toBe('completed');
    expect(completed.streamingId).toBeNull();
    const aborted = applyRunEvent(state(), {
      type: 'run_completed',
      status: 'aborted',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(aborted.run.status).toBe('aborted');
    const maxTurns = applyRunEvent(state(), {
      type: 'run_completed',
      status: 'max_turns',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 9,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(maxTurns.run.status).toBe('completed');
    expect(maxTurns.run.error).toContain('maximum number of turns');
    const errored = applyRunEvent(state(), {
      type: 'run_completed',
      status: 'error',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(errored.run.status).toBe('error');
  });

  it('only changes status for fatal errors', () => {
    const soft = applyRunEvent(state(), { type: 'error', message: 'warn' });
    expect(soft.run.status).toBe('idle');
    expect(soft.run.error).toBe('warn');
    const fatal = applyRunEvent(state(), { type: 'error', message: 'boom', fatal: true });
    expect(fatal.run.status).toBe('error');
  });

  it('ignores config warnings (the shell toasts them) and unknown events', () => {
    const current = state();
    expect(applyRunEvent(current, { type: 'config_warning', messages: ['x'] })).toBe(current);
    expect(applyRunEvent(current, { type: 'mystery' } as unknown as AgentEvent)).toBe(current);
  });
});

describe('pollingErrorPersisted', () => {
  it('judges the pending prompt even when steering text follows it', () => {
    // UI array: optimistic prompt, assistant placeholder, optimistic steer.
    const previous = [user('u1', 'prompt A'), assistant('a1'), user('u2', 'steer B')];
    const settled = [user('s1', 'prompt A'), assistant('s2', 'partial')];
    expect(pollingErrorPersisted(previous, settled, 0)).toBe(true);
  });

  it('reports not persisted when the settled transcript lacks the prompt', () => {
    const previous = [user('u1', 'prompt A'), assistant('a1'), user('u2', 'steer B')];
    expect(pollingErrorPersisted(previous, [], 0)).toBe(false);
    expect(pollingErrorPersisted(previous, [user('s1', 'steer B')], 0)).toBe(false);
  });

  it('falls back to the last user message without a pending index', () => {
    const previous = [user('u1', 'prompt A')];
    expect(pollingErrorPersisted(previous, [user('s1', 'prompt A')], null)).toBe(true);
    expect(pollingErrorPersisted(previous, [], undefined)).toBe(false);
    expect(pollingErrorPersisted([], [], null)).toBe(true);
  });

  it('finds the prompt left of its index after trimming', () => {
    const previous = [user('u0', 'older prompt'), user('u1', 'prompt A'), assistant('a1')];
    const settled = [user('s1', 'prompt A'), assistant('s2', 'partial')];
    expect(pollingErrorPersisted(previous, settled, 1)).toBe(true);
    expect(pollingErrorPersisted(previous, [assistant('s9', 'trimmed away')], 1)).toBe(false);
  });

  it('run_started preserves the pending user index', () => {
    const running = applyRunEvent(state({ run: { ...INITIAL_RUN_UI.run, pendingUserIndex: 3 } }), {
      type: 'run_started',
      runId: 'r',
      sessionId: 's',
      model: 'm',
      permissionMode: 'default',
    });
    expect(running.run.pendingUserIndex).toBe(3);
  });
});
