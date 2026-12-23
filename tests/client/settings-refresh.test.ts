import { describe, expect, it } from 'vitest';
import { createRefreshSequence, refreshReconciledSessions } from '@/lib/client/settings-refresh';
import { reconcileServerSessions } from '@/components/app-shell/session-mode-reconcile';
import {
  createModeState,
  getEntry,
  recordRunStart,
  seedFromSession,
  snapshotModeVersions,
} from '@/components/app-shell/session-mode-state';
import type { SessionSummary } from '@/lib/types';

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-01T00:00:01.000Z';

function summary(
  mode: SessionSummary['permissionMode'],
  updatedAt = T1,
  id = 's1',
): SessionSummary {
  return {
    id,
    title: 't',
    status: 'idle',
    model: 'm',
    providerId: 'zai',
    permissionMode: mode,
    createdAt: T1,
    updatedAt,
    messageCount: 0,
    stats: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    },
  };
}

describe('refreshReconciledSessions', () => {
  it('preserves a run-start mode overlay made while the list fetch is in flight', async () => {
    const state = createModeState();
    seedFromSession(state, { id: 's1', permissionMode: 'default', updatedAt: T1 });
    const current = [summary('default')];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = refreshReconciledSessions({
      snapshotModeVersions: () => snapshotModeVersions(state),
      snapshotSessionIds: () => new Set(['s1']),
      fetchSessions: async () => {
        await gate;
        return { sessions: [summary('default', T2)] };
      },
      reconcileServerSessions: (sessions, captured) =>
        reconcileServerSessions(state, sessions, captured, current, 's1', null, new Set(['s1'])),
    });

    // A mode edit lands while the refresh is waiting on the server.
    recordRunStart(state, 's1', 'plan');
    release();
    const reconciled = await pending;

    expect(reconciled[0]!.permissionMode).toBe('plan');
    expect(getEntry(state, 's1').overlay?.mode).toBe('plan');
  });

  it('lets a clean response seed the mode when no edit intervened', async () => {
    const state = createModeState();
    seedFromSession(state, { id: 's1', permissionMode: 'default', updatedAt: T1 });
    const reconciled = await refreshReconciledSessions({
      snapshotModeVersions: () => snapshotModeVersions(state),
      snapshotSessionIds: () => new Set(['s1']),
      fetchSessions: async () => ({ sessions: [summary('auto', T2)] }),
      reconcileServerSessions: (sessions, captured) =>
        reconcileServerSessions(
          state,
          sessions,
          captured,
          [summary('default')],
          's1',
          null,
          new Set(['s1']),
        ),
    });
    expect(reconciled[0]!.permissionMode).toBe('auto');
  });

  it('retains a session created while the refresh fetch is in flight', async () => {
    const state = createModeState();
    seedFromSession(state, { id: 's1', permissionMode: 'default', updatedAt: T1 });
    const current = [summary('default')];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = refreshReconciledSessions({
      snapshotModeVersions: () => snapshotModeVersions(state),
      snapshotSessionIds: () => new Set(current.map((item) => item.id)),
      fetchSessions: async () => {
        await gate;
        return { sessions: [summary('default')] };
      },
      reconcileServerSessions: (sessions, captured, options) =>
        reconcileServerSessions(
          state,
          sessions,
          captured,
          current,
          's1',
          null,
          options?.initialIds ?? new Set(current.map((item) => item.id)),
        ),
    });
    // The session is created while the GET is pending and the server list
    // has not caught up yet.
    current.unshift(summary('default', T2, 'created-during-fetch'));
    release();
    const reconciled = await pending;
    expect(reconciled.map((item) => item.id)).toEqual(['created-during-fetch', 's1']);
  });

  it('filters a deleted session resurrected by a stale list response', async () => {
    const state = createModeState();
    seedFromSession(state, { id: 's1', permissionMode: 'default', updatedAt: T1 });
    const deletedIds = new Set<string>();
    const current = [summary('default'), summary('default', T1, 'doomed')];
    const reconciled = await refreshReconciledSessions({
      snapshotModeVersions: () => snapshotModeVersions(state),
      snapshotSessionIds: () => new Set(['s1', 'doomed']),
      fetchSessions: async () => {
        deletedIds.add('doomed');
        return { sessions: [summary('default'), summary('default', T1, 'doomed')] };
      },
      reconcileServerSessions: (sessions, captured, options) =>
        reconcileServerSessions(
          state,
          sessions,
          captured,
          current,
          's1',
          null,
          options?.initialIds ?? new Set(current.map((item) => item.id)),
        ),
      getDeletedIds: () => deletedIds,
    });
    expect(reconciled.map((item) => item.id)).toEqual(['s1']);
  });

  it('does not reconcile a stale response superseded by a newer request', async () => {
    const sequence = createRefreshSequence();
    const first = sequence.next();
    const state = createModeState();
    seedFromSession(state, { id: 's1', permissionMode: 'default', updatedAt: T1 });
    const current = [summary('default')];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reconcileCalls = 0;
    const pending = refreshReconciledSessions({
      snapshotModeVersions: () => snapshotModeVersions(state),
      snapshotSessionIds: () => new Set(['s1']),
      fetchSessions: async () => {
        await gate;
        return { sessions: [summary('auto', T2)] };
      },
      reconcileServerSessions: (sessions, captured) => {
        reconcileCalls += 1;
        return reconcileServerSessions(
          state,
          sessions,
          captured,
          current,
          's1',
          null,
          new Set(['s1']),
        );
      },
      isCurrent: () => sequence.isCurrent(first),
    });
    // A newer refresh starts while this response is still in flight.
    sequence.next();
    release();
    const reconciled = await pending;
    expect(reconciled).toEqual([]);
    expect(reconcileCalls).toBe(0);
    expect(getEntry(state, 's1').confirmedMode).toBe('default');
    expect(getEntry(state, 's1').overlay).toBeUndefined();
  });

  it('discards sequence owners that are no longer current', () => {
    const sequence = createRefreshSequence();
    const first = sequence.next();
    const second = sequence.next();
    expect(sequence.isCurrent(first)).toBe(false);
    expect(sequence.isCurrent(second)).toBe(true);
    const third = sequence.next();
    expect(sequence.isCurrent(second)).toBe(false);
    expect(sequence.isCurrent(third)).toBe(true);
  });
});
