import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@/lib/agent/types';
import type { ChatMessage, ToolCallRecord } from '@/lib/types';
import {
  applyRunEvent,
  INITIAL_RUN_UI,
  applyStreamEvent,
  markRunProof,
  submissionPersisted,
  emptyRunProofMaps,
  takeRunProof,
  pollingErrorPersisted,
  promptFoundInTranscript,
  countLocalPromptOccurrences,
  countPromptOccurrences,
  promptEvidenceAtSend,
  promptEvidenceAtSteer,
  promptImageData,
  allocatePersistedCopies,
  promptPersistedInSettled,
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

  it('keeps an earlier compaction card across a later fatal error', () => {
    const compacted = applyRunEvent(state(), {
      type: 'compaction',
      droppedMessages: 3,
      summary: 'earlier summary',
    });
    const errored = applyRunEvent(compacted, {
      type: 'error',
      message: 'History is still over the 160000-character budget.',
      fatal: true,
    });
    expect(errored.run.compaction).toBe('earlier summary');
    expect(errored.run.status).toBe('error');

    const rejectedOnly = applyRunEvent(state(), {
      type: 'error',
      message: 'History is still over the 160000-character budget.',
      fatal: true,
    });
    expect(rejectedOnly.run.compaction).toBeUndefined();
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
    // A fatal error delivered before run_completed survives a terminal
    // event that carries no error field of its own.
    const fatal = applyRunEvent(state(), { type: 'error', message: 'boom', fatal: true });
    const preserved = applyRunEvent(fatal, {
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
    expect(preserved.run.error).toBe('boom');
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
    expect(pollingErrorPersisted([], [], null)).toBe(false);
  });

  it('does not match an older identical prompt when the new one is missing', () => {
    const previous = [user('u0', 'continue'), user('u1', 'continue'), assistant('a1')];
    const settled = [user('s0', 'continue'), assistant('s1', 'partial')];
    expect(pollingErrorPersisted(previous, settled, 1)).toBe(false);
    expect(
      pollingErrorPersisted(previous, [user('s0', 'continue'), user('s1', 'continue')], 1),
    ).toBe(true);
  });

  it('reports not persisted when trimming removed the prompt itself', () => {
    const previous = [user('u0', 'older prompt'), user('u1', 'prompt A'), assistant('a1')];
    expect(pollingErrorPersisted(previous, [user('s0', 'older prompt')], 1)).toBe(false);
  });

  it('recognizes a unique prompt shifted left by trimming', () => {
    const previous = [user('u0', 'older prompt'), user('u1', 'prompt A'), assistant('a1')];
    const settled = [user('s1', 'prompt A'), assistant('s2', 'partial')];
    expect(pollingErrorPersisted(previous, settled, 1)).toBe(true);
  });

  it('compares images in the no-index fallback, not just content', () => {
    const withImage: ChatMessage = {
      ...user('u1', ''),
      meta: { images: [{ mediaType: 'image/png', data: 'img-1' }] },
    };
    const settledImage: ChatMessage = {
      ...user('s1', ''),
      meta: { images: [{ mediaType: 'image/png', data: 'img-1' }] },
    };
    expect(pollingErrorPersisted([withImage], [settledImage], null)).toBe(true);
    expect(pollingErrorPersisted([withImage], [user('s1', '')], null)).toBe(false);
    expect(pollingErrorPersisted([withImage], [user('s1', '')], undefined)).toBe(false);
  });

  it('finds the pending prompt anywhere for compaction-shifted transcripts', () => {
    const previous = [user('u0', 'continue'), user('u1', 'continue'), assistant('a1')];
    const shifted = [user('s0', 'continue'), assistant('s1', 'partial')];
    // Presence is not persistence proof (a repeated older copy matches),
    // but a shifted-but-present prompt must not read as vanished.
    expect(promptFoundInTranscript(previous, shifted, 1)).toBe(true);
    expect(promptFoundInTranscript(previous, [assistant('s1', 'partial')], 1)).toBe(false);
    expect(promptFoundInTranscript([], [], null)).toBe(false);
  });

  it('run_completed clears dismissal evidence but keeps the verdict owner', () => {
    const before = state({
      run: {
        ...INITIAL_RUN_UI.run,
        status: 'error',
        error: 'The run ended with an error.',
        pendingUserIndex: 2,
        awaitingVerdict: true,
        submissionId: 'sub-1',
      },
    });
    const completed = applyRunEvent(before, {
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
    expect(completed.run.error).toBeUndefined();
    expect(completed.run.pendingUserIndex).toBeNull();
    expect(completed.run.awaitingVerdict).toBe(false);
    expect(completed.run.submissionId).toBe('sub-1');
  });

  it('anchors repeated prompts to their own copy, never the older identical one', () => {
    const older = user('c1', 'continue');
    const between = assistant('a1');
    const newer = user('c2', 'continue');
    const base = { content: 'continue', imageData: [] as string[], baseCount: 2 };
    // New copy present after the anchor: persisted.
    expect(
      promptPersistedInSettled({
        ...base,
        settledMessages: [older, between, newer],
        priorOccurrences: 1,
        anchorId: 'a1',
      }),
    ).toBe(true);
    // New copy vanished; the older identical prompt must not satisfy it.
    expect(
      promptPersistedInSettled({
        ...base,
        settledMessages: [older, between],
        priorOccurrences: 1,
        anchorId: 'a1',
      }),
    ).toBe(false);
    // Anchor compacted away: occurrence growth over the prior count judges.
    expect(
      promptPersistedInSettled({
        ...base,
        settledMessages: [newer],
        priorOccurrences: 0,
        anchorId: 'a1',
      }),
    ).toBe(true);
    expect(
      promptPersistedInSettled({
        ...base,
        settledMessages: [older],
        priorOccurrences: 1,
        anchorId: 'a1',
      }),
    ).toBe(false);
  });

  it('counts identical prompts and anchors at the last server message', () => {
    const messages: ChatMessage[] = [
      user('s1', 'continue'),
      assistant('s2'),
      {
        ...user('local-x', 'continue'),
        meta: { images: [{ mediaType: 'image/png', data: 'img' }] },
      },
    ];
    expect(countPromptOccurrences(messages, 'continue', [])).toBe(1);
    // The image-carrying copy is local-only; server evidence counts none.
    expect(countPromptOccurrences(messages, 'continue', ['img'])).toBe(0);
    // Last message is a local optimistic copy: no server anchor.
    expect(promptEvidenceAtSend(messages, 'continue', [])).toEqual({
      priorOccurrences: 1,
      anchorId: null,
    });
    expect(promptEvidenceAtSend(messages.slice(0, 2), 'continue', [])).toEqual({
      priorOccurrences: 1,
      anchorId: 's2',
    });
    expect(promptImageData(messages[2]!)).toEqual(['img']);
    expect(promptImageData(messages[0]!)).toEqual([]);
    // A still-local pending twin is not server evidence for the next send.
    const withLocalTwin: ChatMessage[] = [user('s1', 'continue'), user('local-twin', 'continue')];
    expect(countPromptOccurrences(withLocalTwin, 'continue', [])).toBe(1);
    expect(promptEvidenceAtSend(withLocalTwin, 'continue', [])).toEqual({
      priorOccurrences: 1,
      anchorId: null,
    });
  });

  it('puts a still-local in-flight main prompt inside a steer prior boundary', () => {
    // Before assistant_start the main prompt is a local optimistic copy
    // and no server anchor exists yet. A steer with the same text must
    // not borrow that copy when its own persistence failed.
    const uiBeforeSteer = [user('local-main', 'continue')];
    expect(countLocalPromptOccurrences(uiBeforeSteer, 'continue', [])).toBe(1);
    expect(promptEvidenceAtSteer(uiBeforeSteer, 'continue', [])).toEqual({
      priorOccurrences: 1,
      anchorId: null,
    });
    const mainOnly = [user('srv-main', 'continue'), assistant('a1', 'done')];
    expect(
      promptPersistedInSettled({
        settledMessages: mainOnly,
        content: 'continue',
        imageData: [],
        baseCount: 1,
        priorOccurrences: 1,
        anchorId: null,
      }),
    ).toBe(false);
    const withSteerCopy = [
      user('srv-main', 'continue'),
      user('srv-steer', 'continue'),
      assistant('a1', 'done'),
    ];
    expect(
      promptPersistedInSettled({
        settledMessages: withSteerCopy,
        content: 'continue',
        imageData: [],
        baseCount: 1,
        priorOccurrences: 1,
        anchorId: null,
      }),
    ).toBe(true);
    // With an older server copy, the boundary grows by the local main too.
    const uiWithOlder = [user('srv-old', 'continue'), user('local-main', 'continue')];
    expect(promptEvidenceAtSteer(uiWithOlder, 'continue', [])).toEqual({
      priorOccurrences: 2,
      anchorId: null,
    });
    expect(
      promptPersistedInSettled({
        settledMessages: [
          user('srv-old', 'continue'),
          user('srv-main', 'continue'),
          assistant('a1'),
        ],
        content: 'continue',
        imageData: [],
        baseCount: 2,
        priorOccurrences: 2,
        anchorId: null,
      }),
    ).toBe(false);
    // Allocator: the main entry claims the main copy, the steer restores;
    // a real steer copy settles both.
    const mainEntry = {
      content: 'continue',
      imageData: [] as string[],
      evidence: { baseCount: 0, priorOccurrences: 0, anchorId: null },
    };
    const steerEntry = {
      content: 'continue',
      imageData: [] as string[],
      evidence: { baseCount: 1, priorOccurrences: 1, anchorId: null },
    };
    expect(allocatePersistedCopies([mainEntry, steerEntry], mainOnly)).toEqual([true, false]);
    expect(allocatePersistedCopies([mainEntry, steerEntry], withSteerCopy)).toEqual([true, true]);
  });

  it('allocates one persisted copy to one deferred submission, in order', () => {
    const older = user('c1', 'continue');
    const between = assistant('a1');
    const newer = user('c2', 'continue');
    const first = {
      content: 'continue',
      imageData: [] as string[],
      evidence: { baseCount: 2, priorOccurrences: 1, anchorId: 'a1' },
    };
    const second = {
      content: 'continue',
      imageData: [] as string[],
      evidence: { baseCount: 3, priorOccurrences: 1, anchorId: 'a1' },
    };
    // One new copy for two identical deferred sends: the first claims it.
    expect(allocatePersistedCopies([first, second], [older, between, newer])).toEqual([
      true,
      false,
    ]);
    // Two new copies settle both.
    expect(
      allocatePersistedCopies([first, second], [older, between, newer, user('c3', 'continue')]),
    ).toEqual([true, true]);
    // No new copy: neither settles from the older identical prompt.
    expect(allocatePersistedCopies([first, second], [older, between])).toEqual([false, false]);
    // B anchored on A's still-local copy (no anchor): the predating older
    // copy is outside B's prior boundary and must never be assigned to B,
    // even though A's new copy makes the total count exceed B's prior.
    const bNoAnchor = {
      content: 'continue',
      imageData: [] as string[],
      evidence: { baseCount: 3, priorOccurrences: 1, anchorId: null },
    };
    expect(allocatePersistedCopies([first, bNoAnchor], [older, between, newer])).toEqual([
      true,
      false,
    ]);
    // Both sends anchored on a still-local copy: the prior boundary alone
    // splits one new copy between them, and the older copy settles neither.
    const aNoAnchor = {
      content: 'continue',
      imageData: [] as string[],
      evidence: { baseCount: 2, priorOccurrences: 1, anchorId: null },
    };
    expect(allocatePersistedCopies([aNoAnchor, bNoAnchor], [older, between, newer])).toEqual([
      true,
      false,
    ]);
    expect(allocatePersistedCopies([aNoAnchor, bNoAnchor], [older, between])).toEqual([
      false,
      false,
    ]);
  });

  it('run_started preserves the pending user index and send evidence', () => {
    const running = applyRunEvent(
      state({
        run: {
          ...INITIAL_RUN_UI.run,
          pendingUserIndex: 3,
          pendingAnchorId: 'a9',
          pendingPriorOccurrences: 2,
          submissionId: 'sub-9',
        },
      }),
      {
        type: 'run_started',
        runId: 'r',
        sessionId: 's',
        model: 'm',
        permissionMode: 'default',
      },
    );
    expect(running.run.pendingUserIndex).toBe(3);
    expect(running.run.pendingAnchorId).toBe('a9');
    expect(running.run.pendingPriorOccurrences).toBe(2);
    expect(running.run.submissionId).toBe('sub-9');
  });
});

describe('markRunProof', () => {
  const startedEvent = {
    type: 'run_started' as const,
    runId: 'r',
    sessionId: 's1',
    model: 'm',
    permissionMode: 'default',
  };
  const completedEvent = (status: 'completed' | 'error' | 'aborted') => ({
    type: 'run_completed' as const,
    status,
    stats: {
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    },
  });
  const proof = () => ({
    seqs: new Map<string, number>(),
    started: new Set<string>(),
    completed: new Set<string>(),
  });

  it('keys run_started proof to the owning send sequence', () => {
    const maps = proof();
    maps.seqs.set('s1', 3);
    markRunProof(startedEvent, maps, 's1');
    expect(maps.started.has('s1#3')).toBe(true);
    markRunProof(startedEvent, proof(), 's1');
    expect(maps.started.has('s1#3')).toBe(true);
  });

  it('marks completion only for non-error terminals on the active session', () => {
    const maps = proof();
    maps.seqs.set('s1', 2);
    markRunProof(completedEvent('completed'), maps, 's1');
    expect(maps.completed.has('s1#2')).toBe(true);
    markRunProof(completedEvent('error'), maps, 's1');
    expect(maps.completed.has('s1#2')).toBe(true);
    const other = proof();
    other.seqs.set('s1', 2);
    markRunProof(completedEvent('completed'), other, 'other-session');
    expect(other.completed.size).toBe(0);
  });

  it('empty proof maps start clean and takeRunProof consumes entries once', () => {
    const maps = emptyRunProofMaps();
    maps.seqs.set('s1', 7);
    markRunProof(startedEvent, maps, 's1');
    markRunProof(completedEvent('completed'), maps, 's1');
    expect(takeRunProof(maps, 's1', 7)).toEqual({ started: true, completed: true });
    expect(takeRunProof(maps, 's1', 7)).toEqual({ started: false, completed: false });
  });

  it('marks aborted completion proof only after run_started', () => {
    const noStart = proof();
    noStart.seqs.set('s1', 4);
    markRunProof(completedEvent('aborted'), noStart, 's1');
    expect(noStart.completed.size).toBe(0);
    const withStart = proof();
    withStart.seqs.set('s1', 4);
    markRunProof(startedEvent, withStart, 's1');
    markRunProof(completedEvent('aborted'), withStart, 's1');
    expect(withStart.completed.has('s1#4')).toBe(true);
  });

  it('applyStreamEvent toasts config warnings without applying state', () => {
    const maps = proof();
    const toasts: string[] = [];
    let applied = false;
    applyStreamEvent(
      { type: 'config_warning', messages: ['bad mode'] },
      maps,
      's1',
      () => {
        applied = true;
      },
      (message) => toasts.push(message),
    );
    expect(toasts).toEqual(['forge.json: bad mode']);
    expect(applied).toBe(false);
  });
});

describe('submissionPersisted evidence', () => {
  const imageUser = (id: string, data: string) =>
    ({
      ...user(id, ''),
      meta: { images: [{ mediaType: 'image/png', data }] },
    }) as ChatMessage;

  it('requires matching image data for empty-content submissions', () => {
    const settled = [imageUser('s1', 'AAA')];
    expect(submissionPersisted(false, false, settled, 0, '', ['AAA'])).toBe(true);
    expect(submissionPersisted(false, false, settled, 0, '', ['BBB'])).toBe(false);
    // Attachment count must match too: a text-only submission cannot claim
    // a settled message that carries images, and vice versa.
    expect(submissionPersisted(false, false, settled, 0, '', [])).toBe(false);
    expect(submissionPersisted(false, false, [user('s3', '')], 0, '', [])).toBe(true);
    expect(submissionPersisted(false, false, [user('s2', 'text')], 0, '', ['AAA'])).toBe(false);
  });

  it('takeRunProof consumes only the owning sequence entries', () => {
    const proof = {
      seqs: new Map([['s1', 2]]),
      started: new Set(['s1#2']),
      completed: new Set(['s1#1']),
    };
    expect(takeRunProof(proof, 's1', 2)).toEqual({ started: true, completed: false });
    expect(proof.started.has('s1#2')).toBe(false);
    expect(proof.completed.has('s1#1')).toBe(true);
  });

  it('markRunProof ignores events from a stale send sequence', () => {
    const maps = {
      seqs: new Map([['s1', 2]]),
      started: new Set<string>(),
      completed: new Set<string>(),
    };
    markRunProof(
      { type: 'run_started', runId: 'r', sessionId: 's1', model: 'm', permissionMode: 'default' },
      maps,
      's1',
      1,
    );
    expect(maps.started.size).toBe(0);
    markRunProof(
      { type: 'run_started', runId: 'r', sessionId: 's1', model: 'm', permissionMode: 'default' },
      maps,
      's1',
      2,
    );
    expect(maps.started.has('s1#2')).toBe(true);
  });
});
