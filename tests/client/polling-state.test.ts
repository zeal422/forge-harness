import { describe, expect, it } from 'vitest';
import { applyPollingDetail } from '@/components/app-shell/polling-state';
import { INITIAL_RUN_UI, type RunUiState } from '@/lib/client/run-events';
import type { SessionDetail } from '@/lib/types';

function detail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: 's1',
    title: 't',
    status: 'running',
    model: 'm',
    providerId: 'p',
    permissionMode: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 0,
    stats: INITIAL_RUN_UI.run.usage
      ? {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          toolCalls: 0,
          turns: 0,
          durationMs: 0,
          costUsd: 0,
        }
      : ({} as SessionDetail['stats']),
    systemPrompt: null,
    todos: [],
    messages: [],
    ...overrides,
  } as SessionDetail;
}

const pending = {
  approvals: [
    {
      callId: 'c1',
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-1',
      tool: 'bash',
      args: {},
      reason: 'r',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  questions: [
    {
      callId: 'q1',
      interactionId: 'int-q1',
      toolCallInstanceId: 'inst-q1',
      question: 'which?',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
};

function runningState(overrides: Partial<RunUiState> = {}): RunUiState {
  return {
    ...INITIAL_RUN_UI,
    run: { ...INITIAL_RUN_UI.run, status: 'running' },
    ...overrides,
  };
}

describe('applyPollingDetail pending hydration', () => {
  it('hydrates pending on a running poll and accepts it', () => {
    const result = applyPollingDetail(runningState(), detail(), pending, true);
    expect(result.accepted).toBe(true);
    expect(result.state.approvals['inst-1']).toMatchObject({ interactionId: 'int-1' });
    expect(result.state.questions['inst-q1']).toMatchObject({ interactionId: 'int-q1' });
  });

  it('hydrates pending on the deferred-error rejoin branch', () => {
    const previous = runningState({
      run: { ...INITIAL_RUN_UI.run, status: 'error', awaitingVerdict: true, error: 'lost' },
    });
    const result = applyPollingDetail(previous, detail(), pending, true);
    expect(result.accepted).toBe(true);
    expect(result.state.run.status).toBe('running');
    expect(result.state.run.error).toBeUndefined();
    expect(result.state.approvals['inst-1']).toBeDefined();
  });

  it('clears pending on a later poll with empty pending', () => {
    const hydrated = applyPollingDetail(runningState(), detail(), pending, true).state;
    const cleared = applyPollingDetail(hydrated, detail(), { approvals: [], questions: [] }, true);
    expect(cleared.accepted).toBe(true);
    expect(cleared.state.approvals).toEqual({});
    expect(cleared.state.questions).toEqual({});
  });

  it('preserves pending when the payload omits it', () => {
    const hydrated = applyPollingDetail(runningState(), detail(), pending, true).state;
    const result = applyPollingDetail(hydrated, detail(), undefined, true);
    expect(result.state.approvals['inst-1']).toBeDefined();
    expect(result.state.questions['inst-q1']).toBeDefined();
  });

  it('settles a current terminal snapshot and clears pending', () => {
    const userMessage = {
      id: 'u1',
      sessionId: 's1',
      role: 'user' as const,
      content: 'hello',
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    };
    const previous = runningState({
      messages: [userMessage],
      approvals: { 'inst-1': pending.approvals[0]! },
      run: {
        ...INITIAL_RUN_UI.run,
        status: 'running',
        pendingUserIndex: 0,
        pendingAnchorId: null,
        pendingPriorOccurrences: 0,
      },
    });
    const result = applyPollingDetail(
      previous,
      detail({ status: 'idle', messages: [userMessage] }),
      { approvals: [], questions: [] },
      true,
    );
    expect(result.accepted).toBe(true);
    expect(result.state.run.status).toBe('completed');
    expect(result.state.approvals).toEqual({});
  });
});

describe('applyPollingDetail redacted prompt persistence', () => {
  const rawPrompt = 'open https://alice:hunter2@example.com';
  const settledPrompt = {
    id: 'u1',
    sessionId: 's1',
    role: 'user' as const,
    content: 'open https://alice:[redacted]@example.com',
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
  const localPrompt = {
    ...settledPrompt,
    id: 'local-1',
    content: rawPrompt,
  };

  it('settles a terminal poll as completed when the settled prompt is redacted', () => {
    const previous = runningState({
      messages: [localPrompt],
      run: {
        ...INITIAL_RUN_UI.run,
        status: 'running',
        pendingUserIndex: 0,
        pendingAnchorId: null,
        pendingPriorOccurrences: 0,
      },
    });
    const result = applyPollingDetail(
      previous,
      detail({ status: 'idle', messages: [settledPrompt] }),
      { approvals: [], questions: [] },
      true,
    );
    expect(result.state.run.status).toBe('completed');
    expect(result.state.run.errorPersisted).toBeUndefined();
    expect(result.state.messages[0]!.content).toBe(settledPrompt.content);
  });

  it('keeps a redacted settled prompt unpersisted when only an older copy exists', () => {
    const previous = runningState({
      messages: [{ ...settledPrompt, id: 'u0' }, localPrompt],
      run: {
        ...INITIAL_RUN_UI.run,
        status: 'running',
        pendingUserIndex: 1,
        pendingAnchorId: 'u0',
        pendingPriorOccurrences: 1,
      },
    });
    const result = applyPollingDetail(
      previous,
      detail({ status: 'idle', messages: [{ ...settledPrompt, id: 'u0' }] }),
      { approvals: [], questions: [] },
      true,
    );
    // Only the older identical (redacted) copy predates the anchor: the
    // new send did not persist, so the poll settles it as an error with
    // errorPersisted false rather than borrowing the older copy.
    expect(result.state.run.status).toBe('error');
    expect(result.state.run.errorPersisted).toBe(false);
  });
});

describe('applyPollingDetail stale snapshots', () => {
  it('rejects a stale running snapshot with every field preserved', () => {
    const previous = runningState({
      approvals: { 'inst-1': pending.approvals[0]! },
      workspaceVersion: 7,
    });
    const result = applyPollingDetail(previous, detail(), { approvals: [], questions: [] }, false);
    expect(result.accepted).toBe(false);
    expect(result.state).toBe(previous);
    expect(result.state.approvals['inst-1']).toBeDefined();
    expect(result.state.workspaceVersion).toBe(7);
  });

  it('rejects a stale terminal snapshot without clearing newer pending state', () => {
    const previous = runningState({
      approvals: { 'inst-1': pending.approvals[0]! },
      questions: { 'inst-q1': pending.questions[0]! },
    });
    const result = applyPollingDetail(
      previous,
      detail({ status: 'idle' }),
      { approvals: [], questions: [] },
      false,
    );
    expect(result.accepted).toBe(false);
    expect(result.state).toBe(previous);
    expect(result.state.run.status).toBe('running');
    expect(result.state.approvals['inst-1']).toBeDefined();
    expect(result.state.questions['inst-q1']).toBeDefined();
  });
});
