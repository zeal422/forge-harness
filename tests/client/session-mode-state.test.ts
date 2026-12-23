import { describe, expect, it } from 'vitest';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import {
  applyDefaultMode,
  changeMode,
  changeModeNoSession,
  clampToAllowedModes,
  createModeState,
  getEntry,
  getModeVersion,
  onModePatchFailure,
  onModePatchSuccess,
  presentMode,
  recordRunStart,
  revertRunStart,
  seedFromSession,
  settleMode,
  snapshotModeVersions,
} from '@/components/app-shell/session-mode-state';
import {
  reconcileServerSession as reconcileDetail,
  reconcileServerSessions as reconcileList,
  withActiveListMode,
} from '@/components/app-shell/session-mode-reconcile';

const T1 = '2026-01-01T00:00:00.001Z';
const T2 = '2026-01-01T00:00:00.002Z';
const T3 = '2026-01-01T00:00:00.003Z';
const T4 = '2026-01-01T00:00:00.004Z';
const T5 = '2026-01-01T00:00:00.005Z';

function detail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: 's1',
    title: 't',
    status: 'idle',
    model: 'm',
    providerId: 'p',
    permissionMode: 'default',
    createdAt: T1,
    updatedAt: T1,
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
    systemPrompt: null,
    todos: [],
    messages: [],
    ...overrides,
  } as SessionDetail;
}

function summary(id: string, mode: PermissionMode, updatedAt: string): SessionSummary {
  return {
    ...detail({ id, permissionMode: mode, updatedAt }),
  } as SessionSummary;
}

describe('mode queue and promise outcomes', () => {
  it('coalesces rapid selections into one in-flight plus one pending', async () => {
    const state = createModeState();
    const first = changeMode(state, 's1', 'plan');
    expect(first.effect).toMatchObject({ mode: 'plan', version: 1 });
    const second = changeMode(state, 's1', 'auto');
    expect(second.effect).toBeUndefined();
    const third = changeMode(state, 's1', 'default');
    expect(third.effect).toBeUndefined();
    const dispatched = onModePatchSuccess(state, 's1', 1, 'plan', T1);
    expect(dispatched.effect).toMatchObject({ mode: 'default', version: 3 });
    await expect(first.promise).resolves.toEqual({ ok: true, mode: 'plan' });
    const done = onModePatchSuccess(state, 's1', 3, 'default', T2);
    expect(done.displayMode).toBe('default');
    // Superseded selections resolve with the superseding settled result.
    await expect(second.promise).resolves.toEqual({ ok: true, mode: 'default' });
    await expect(third.promise).resolves.toEqual({ ok: true, mode: 'default' });
  });

  it('settleMode waits for the queue and resolves the confirmed mode', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    changeMode(state, 's1', 'plan');
    const settled = settleMode(state, 's1', 'default');
    onModePatchSuccess(state, 's1', getModeVersion(state, 's1'), 'plan', T2);
    await expect(settled.promise).resolves.toBe('plan');
  });

  it('rolls back to the confirmed baseline on failure', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const change = changeMode(state, 's1', 'plan');
    const version = getModeVersion(state, 's1');
    const failed = onModePatchFailure(state, 's1', version, 'boom', 'default');
    expect(failed.displayMode).toBe('default');
    expect(failed.error).toBe('boom');
    await expect(change.promise).resolves.toEqual({ ok: false, mode: 'default', error: 'boom' });
    await expect(settleMode(state, 's1', 'plan').promise).resolves.toBe('default');
  });

  it('ignores superseded failures for display while the queue continues', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const first = changeMode(state, 's1', 'plan');
    const second = changeMode(state, 's1', 'auto');
    const failed = onModePatchFailure(state, 's1', 2, 'boom', 'default');
    // Version 2 is the first item (seed bumped to 1, first change to 2).
    expect(failed.error).toBeUndefined();
    expect(failed.displayMode).toBeUndefined();
    expect(failed.effect).toMatchObject({ mode: 'auto' });
    await expect(first.promise).resolves.toMatchObject({ ok: false, error: 'boom' });
    onModePatchSuccess(state, 's1', 3, 'auto', T2);
    await expect(second.promise).resolves.toEqual({ ok: true, mode: 'auto' });
  });

  it('ignores stale-token successes without touching the baseline', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const change = changeMode(state, 's1', 'plan');
    const stale = onModePatchSuccess(state, 's1', 99, 'auto', T5);
    expect(stale).toEqual({ effect: undefined, displayMode: undefined });
    onModePatchSuccess(state, 's1', getModeVersion(state, 's1'), 'plan', T2);
    await expect(change.promise).resolves.toEqual({ ok: true, mode: 'plan' });
  });
});

describe('baseline guards and observed promotion', () => {
  it('rejects older and equal-timestamp different-mode responses', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'plan', updatedAt: T3 }));
    const change = changeMode(state, 's1', 'auto');
    const res = onModePatchSuccess(state, 's1', getModeVersion(state, 's1'), 'auto', T2);
    expect(res.displayMode).toBeUndefined();
    await expect(change.promise).resolves.toEqual({ ok: true, mode: 'plan' });
    await expect(settleMode(state, 's1', 'auto').promise).resolves.toBe('plan');
  });

  it('promotes an observed newer mode after a stale PATCH settles', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    changeMode(state, 's1', 'plan');
    const settled = settleMode(state, 's1', 'default');
    // Content-fresh detail at T3 observed while the PATCH is in flight:
    // seeding is blocked, recording is not.
    const blocked = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T3 }),
      0,
      detail({ permissionMode: 'default', updatedAt: T1 }),
    );
    expect(blocked.applied).toBe(false);
    expect(blocked.presentedMode).toBe('plan');
    // The in-flight PATCH later succeeds with an older timestamp.
    const res = onModePatchSuccess(state, 's1', getModeVersion(state, 's1'), 'plan', T2);
    expect(res.displayMode).toBe('auto');
    await expect(settled.promise).resolves.toBe('auto');
  });
});

describe('reconcile guards', () => {
  it('keeps newer displayed fields when a delayed detail is older', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'plan', updatedAt: T3 }));
    const current = detail({
      permissionMode: 'plan',
      updatedAt: T3,
      title: 'newer',
      messages: [
        {
          id: 'm1',
          sessionId: 's1',
          role: 'user',
          content: 'newer prompt',
          meta: {},
          createdAt: T3,
          toolCalls: [],
        },
      ],
    });
    const result = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T2, title: 'older' }),
      getModeVersion(state, 's1'),
      current,
    );
    expect(result.applied).toBe(false);
    expect(result.session.title).toBe('newer');
    expect(result.session.updatedAt).toBe(T3);
    expect(result.session.permissionMode).toBe('plan');
  });

  it('applies newer-than-displayed fields with their own timestamp while preserving mode', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'plan', updatedAt: T5 }));
    const current = detail({ permissionMode: 'plan', updatedAt: T3, title: 'displayed' });
    const result = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T4, title: 'fresh fields' }),
      getModeVersion(state, 's1'),
      current,
    );
    expect(result.applied).toBe(false);
    expect(result.session.title).toBe('fresh fields');
    expect(result.session.updatedAt).toBe(T4);
    expect(result.session.permissionMode).toBe('plan');
  });

  it('seeds from a fresh snapshot when no baseline exists', () => {
    const state = createModeState();
    const result = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T2 }),
      0,
      null,
    );
    expect(result.applied).toBe(true);
    expect(result.presentedMode).toBe('auto');
  });

  it('retains sessions created during a stale list fetch only', () => {
    const state = createModeState();
    const existing = summary('old', 'default', T1);
    const created = summary('new', 'auto', T4);
    const result = reconcileList(
      state,
      [summary('old', 'plan', T2)],
      new Map(),
      [existing, created],
      null,
      null,
      new Set(['old']),
    );
    expect(result.map((item) => item.id)).toEqual(['new', 'old']);
    expect(result.find((item) => item.id === 'old')!.permissionMode).toBe('plan');
  });

  it('drops omitted sessions that existed when the fetch started', () => {
    const state = createModeState();
    const result = reconcileList(
      state,
      [summary('keep', 'default', T1)],
      new Map(),
      [summary('keep', 'default', T1), summary('deleted', 'default', T1)],
      null,
      null,
      new Set(['keep', 'deleted']),
    );
    expect(result.map((item) => item.id)).toEqual(['keep']);
  });
});

describe('overlay, seeding, and presentation', () => {
  it('records and reverts run-start overlays by version', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const overlay = recordRunStart(state, 's1', 'plan');
    expect(revertRunStart(state, 's1', overlay + 99, 'default')).toBeUndefined();
    expect(revertRunStart(state, 's1', overlay, 'default')).toBe('default');
    // Overlay cleared: a second revert is a no-op.
    expect(revertRunStart(state, 's1', overlay, 'default')).toBeUndefined();
  });

  it('seeds raw baseline while presenting the clamped mode', () => {
    const state = createModeState();
    clampToAllowedModes(state, ['auto']);
    expect(presentMode(state, 'plan')).toBe('auto');
    const display = seedFromSession(state, detail({ permissionMode: 'plan', updatedAt: T1 }));
    expect(display).toBe('auto');
  });

  it('applies the saved default to the no-session mode without touching entries', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'auto', updatedAt: T1 }));
    expect(applyDefaultMode(state, 'plan')).toBe('plan');
    expect(state.noSessionMode).toBe('plan');
    expect(getEntry(state, 's1').confirmedMode).toBe('auto');
    clampToAllowedModes(state, ['auto']);
    expect(applyDefaultMode(state, 'plan')).toBe('auto');
  });

  it('clamps no-session changes without queueing', async () => {
    const state = createModeState();
    clampToAllowedModes(state, ['auto', 'default']);
    expect(changeModeNoSession(state, 'plan')).toEqual({ ok: true, mode: 'auto' });
    expect(changeModeNoSession(state, 'default')).toEqual({ ok: true, mode: 'default' });
    void snapshotModeVersions;
  });
});

describe('settle promotion and overlay edges', () => {
  it('promotes an observed mode at settle time when the queue is empty', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    // Version-blocked reconcile records the observed mode without seeding.
    const blocked = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T3 }),
      999,
      detail({ permissionMode: 'default', updatedAt: T1 }),
    );
    expect(blocked.applied).toBe(false);
    const settled = settleMode(state, 's1', 'default');
    expect(settled.displayMode).toBe('auto');
    await expect(settled.promise).resolves.toBe('auto');
  });

  it('accepts an equal-timestamp success with the same server mode', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'auto', updatedAt: T2 }));
    const change = changeMode(state, 's1', 'plan');
    const res = onModePatchSuccess(state, 's1', getModeVersion(state, 's1'), 'auto', T2);
    expect(res.displayMode).toBe('auto');
    await expect(change.promise).resolves.toEqual({ ok: true, mode: 'auto' });
  });

  it('revert during an in-flight PATCH clears the overlay without display', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const overlay = recordRunStart(state, 's1', 'plan');
    changeMode(state, 's1', 'auto');
    expect(revertRunStart(state, 's1', overlay, 'default')).toBeUndefined();
    // Overlay was cleared even though no display restore happened.
    expect(revertRunStart(state, 's1', overlay, 'default')).toBeUndefined();
  });

  it('settle with no baseline falls back to the supplied mode', async () => {
    const state = createModeState();
    await expect(settleMode(state, 's-other', 'plan').promise).resolves.toBe('plan');
  });
});

describe('review-cycle regressions', () => {
  it('list entry without a current summary falls back to the newer active detail', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'plan', updatedAt: T5 }));
    const currentDetail = detail({
      permissionMode: 'plan',
      updatedAt: T5,
      title: 'active newer',
    });
    const result = reconcileList(
      state,
      [summary('s1', 'auto', T2)],
      new Map([['s1', getModeVersion(state, 's1')]]),
      [],
      's1',
      currentDetail,
      new Set(),
    );
    expect(result).toHaveLength(1);
    expect(result[0]!.title).toBe('active newer');
    expect(result[0]!.updatedAt).toBe(T5);
    expect(result[0]!.permissionMode).toBe('plan');
  });

  it('resolves the first selection with the observed mode, not the stale response', async () => {
    const state = createModeState();
    const first = changeMode(state, 's1', 'plan');
    const second = changeMode(state, 's1', 'default');
    // Observed newer mode recorded while the first PATCH is in flight
    // (no confirmed baseline exists yet in this scenario).
    reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T4 }),
      999,
      detail({ permissionMode: 'default', updatedAt: T1 }),
    );
    const dispatched = onModePatchSuccess(state, 's1', 1, 'plan', T2);
    expect(dispatched.effect).toMatchObject({ mode: 'default' });
    await expect(first.promise).resolves.toEqual({ ok: true, mode: 'auto' });
    onModePatchSuccess(state, 's1', 2, 'default', T3);
    await expect(second.promise).resolves.toEqual({ ok: true, mode: 'auto' });
  });
});

describe('stale overlay regression', () => {
  it('a newer confirmed PATCH supersedes an older run-start overlay', async () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    recordRunStart(state, 's1', 'default');
    const change = changeMode(state, 's1', 'plan');
    const res = onModePatchSuccess(state, 's1', getModeVersion(state, 's1'), 'plan', T2);
    expect(res.displayMode).toBe('plan');
    await expect(change.promise).resolves.toEqual({ ok: true, mode: 'plan' });
    // Reconcile now presents the confirmed mode, not the stale overlay.
    const reconciled = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T1 }),
      999,
      detail({ permissionMode: 'default', updatedAt: T1 }),
    );
    expect(reconciled.presentedMode).toBe('plan');
  });
});

describe('observed-mode freshness guards', () => {
  it('stale detail responses cannot seed over a retained observation', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const current = detail({ permissionMode: 'default', updatedAt: T1 });
    // Version-blocked reconcile retains the newer observed auto at T4.
    const observed = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T4 }),
      999,
      current,
    );
    expect(observed.applied).toBe(false);
    // A stale plan response at T2 must not seed, replace, or clear it.
    const stale = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'plan', updatedAt: T2 }),
      getModeVersion(state, 's1'),
      current,
    );
    expect(stale.applied).toBe(false);
    expect(stale.presentedMode).toBe('default');
    // An equal-timestamp response may seed (and clears the observation).
    const equal = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T4 }),
      getModeVersion(state, 's1'),
      current,
    );
    expect(equal.applied).toBe(true);
    expect(equal.presentedMode).toBe('auto');
    // A newer response seeds normally afterwards.
    const newer = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'plan', updatedAt: T5 }),
      getModeVersion(state, 's1'),
      detail({ permissionMode: 'auto', updatedAt: T4 }),
    );
    expect(newer.applied).toBe(true);
    expect(newer.presentedMode).toBe('plan');
  });

  it('stale list responses cannot seed over a retained observation', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const currentDetail = detail({ permissionMode: 'default', updatedAt: T1 });
    reconcileList(
      state,
      [summary('s1', 'auto', T4)],
      new Map([['s1', 999]]),
      [summary('s1', 'default', T1)],
      's1',
      currentDetail,
      new Set(['s1']),
    );
    const stale = reconcileList(
      state,
      [summary('s1', 'plan', T2)],
      new Map([['s1', getModeVersion(state, 's1')]]),
      [summary('s1', 'default', T1)],
      's1',
      currentDetail,
      new Set(['s1']),
    );
    expect(stale[0]!.permissionMode).toBe('default');
    const equal = reconcileList(
      state,
      [summary('s1', 'auto', T4)],
      new Map([['s1', getModeVersion(state, 's1')]]),
      [summary('s1', 'default', T1)],
      's1',
      currentDetail,
      new Set(['s1']),
    );
    expect(equal[0]!.permissionMode).toBe('auto');
  });

  it('revertRunStart promotes a retained observation instead of the overlay fallback', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const overlay = recordRunStart(state, 's1', 'plan');
    reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T4 }),
      999,
      detail({ permissionMode: 'default', updatedAt: T1 }),
    );
    expect(revertRunStart(state, 's1', overlay, 'default')).toBe('auto');
    // The promoted baseline is the observed mode from here on.
    expect(revertRunStart(state, 's1', overlay, 'default')).toBeUndefined();
  });

  it('revertRunStart on an unseeded session falls back instead of keeping the overlay', () => {
    const state = createModeState();
    const overlay = recordRunStart(state, 's1', 'plan');
    expect(revertRunStart(state, 's1', overlay, 'default')).toBe('default');
  });

  it('queued PATCH settlement prefers a newer retained observation without promoting it', async () => {
    for (const fail of [false, true]) {
      const state = createModeState();
      seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
      const first = changeMode(state, 's1', 'plan');
      const second = changeMode(state, 's1', 'auto');
      reconcileDetail(
        state,
        's1',
        detail({ permissionMode: 'auto', updatedAt: T3 }),
        999,
        detail({ permissionMode: 'default', updatedAt: T1 }),
      );
      if (fail) {
        onModePatchFailure(state, 's1', first.version, 'boom', 'default');
      } else {
        onModePatchSuccess(state, 's1', first.version, 'plan', T2);
      }
      await expect(first.promise).resolves.toMatchObject({
        ok: !fail,
        mode: 'auto',
      });
      const entry = getEntry(state, 's1');
      // The observation stays retained and unpromoted while queued.
      expect(entry.observedMode).toBe('auto');
      expect(entry.observedModeUpdatedAt).toBe(T3);
      expect(entry.inFlight?.version).toBe(second.version);
      // Drain the queued PATCH; promotion happens only now.
      onModePatchSuccess(state, 's1', second.version, 'auto', T4);
      await expect(second.promise).resolves.toMatchObject({ ok: true, mode: 'auto' });
      expect(getEntry(state, 's1').confirmedMode).toBe('auto');
    }
  });

  it('commits a newer list mode onto the displayed detail without touching other fields', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'default', updatedAt: T1 }));
    const captured = getModeVersion(state, 's1');
    const displayed = reconcileDetail(
      state,
      's1',
      detail({ permissionMode: 'auto', updatedAt: T2, title: 'from detail' }),
      captured,
      detail({ permissionMode: 'default', updatedAt: T1 }),
    ).session;
    expect(displayed.permissionMode).toBe('auto');
    const list = reconcileList(
      state,
      [summary('s1', 'plan', T3)],
      new Map([['s1', captured]]),
      [summary('s1', 'default', T1)],
      's1',
      displayed,
      new Set(['s1']),
    );
    expect(list[0]!.permissionMode).toBe('plan');
    const committed = withActiveListMode(displayed, list);
    expect(committed.permissionMode).toBe('plan');
    expect(committed.title).toBe('from detail');
    expect(committed.updatedAt).toBe(T2);
    // An older list response cannot overwrite the fresher detail mode.
    const stale = reconcileList(
      state,
      [summary('s1', 'auto', T2)],
      new Map([['s1', getModeVersion(state, 's1')]]),
      [summary('s1', 'default', T1)],
      's1',
      committed,
      new Set(['s1']),
    );
    expect(withActiveListMode(committed, stale).permissionMode).toBe('plan');
  });
});

describe('resync list reconciliation inputs', () => {
  it('keeps newer displayed detail fields over an older list entry', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'plan', updatedAt: T5 }));
    const displayed = detail({
      permissionMode: 'plan',
      updatedAt: T5,
      title: 'displayed newer',
      status: 'running',
    });
    const olderListEntry = {
      ...summary('s1', 'auto', T2),
      title: 'older list',
      status: 'idle' as const,
    };
    const result = reconcileList(
      state,
      [olderListEntry],
      new Map([['s1', getModeVersion(state, 's1')]]),
      [summary('s1', 'default', T1)],
      's1',
      displayed,
      new Set(['s1']),
    );
    expect(result[0]!.title).toBe('displayed newer');
    expect(result[0]!.updatedAt).toBe(T5);
    expect(result[0]!.status).toBe('running');
    expect(result[0]!.permissionMode).toBe('plan');
  });
});

describe('list fallback newest source', () => {
  it('prefers the active detail over an older current summary', () => {
    const state = createModeState();
    seedFromSession(state, detail({ permissionMode: 'plan', updatedAt: T5 }));
    const result = reconcileList(
      state,
      [summary('s1', 'auto', T2)],
      new Map([['s1', getModeVersion(state, 's1')]]),
      [summary('s1', 'default', T1)],
      's1',
      detail({ permissionMode: 'plan', updatedAt: T5, title: 'active newest' }),
      new Set(['s1']),
    );
    expect(result[0]!.title).toBe('active newest');
    expect(result[0]!.updatedAt).toBe(T5);
  });
});
