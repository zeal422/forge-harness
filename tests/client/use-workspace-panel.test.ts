import { beforeEach, describe, expect, it, vi } from 'vitest';

// The node test environment has no DOM renderer, so the hook runs against
// a minimal fake React with slot-based state/ref storage, mirroring the
// pattern in hooks.test.ts. Effects are captured per render and driven
// manually; apiFetch is a deferred queue the tests resolve in any order.
const fake = vi.hoisted(() => ({
  states: [] as unknown[],
  setters: [] as Array<(value: unknown) => void>,
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<() => void | (() => void)>,
  cursor: 0,
  effectCalls: 0,
  apiCalls: [] as Array<{
    path: string;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  }>,
}));

vi.mock('react', () => ({
  useState: (init: unknown) => {
    const slot = fake.cursor++;
    if (!(slot in fake.states)) {
      fake.states[slot] = typeof init === 'function' ? (init as () => unknown)() : init;
      fake.setters[slot] = (value: unknown) => {
        fake.states[slot] =
          typeof value === 'function'
            ? (value as (previous: unknown) => unknown)(fake.states[slot])
            : value;
      };
    }
    return [fake.states[slot], fake.setters[slot]];
  },
  useRef: (init: unknown) => {
    const slot = fake.cursor++;
    if (!(slot in fake.refs)) fake.refs[slot] = { current: init };
    return fake.refs[slot];
  },
  useCallback: (callback: unknown) => {
    fake.cursor++;
    return callback;
  },
  useLayoutEffect: (callback: () => void | (() => void)) => {
    fake.effects[fake.cursor++] = callback;
  },
  useEffect: (callback: () => void | (() => void)) => {
    // The panel hook's passive effects are its last hook calls, so
    // finishing the second ends the render: reset the slot cursor for
    // the next simulated render.
    fake.effects[fake.cursor++] = callback;
    fake.effectCalls += 1;
    if (fake.effectCalls === 2) {
      fake.effectCalls = 0;
      fake.cursor = 0;
    }
  },
}));

vi.mock('@/lib/client/api', () => ({
  apiFetch: (path: string) =>
    new Promise((resolve, reject) => {
      fake.apiCalls.push({ path, resolve, reject });
    }),
}));

import { useWorkspacePanelData, type WorkspacePanelData } from '@/lib/client/use-workspace-panel';
import { publishWorkspaceTrustChange } from '@/lib/client/workspace-trust';

function usePanel(sessionId: string | null, enabled = true, version = 1): WorkspacePanelData {
  return useWorkspacePanelData(sessionId, version, enabled);
}

/** Runs the effect captured by the latest render and returns its cleanup. */
/** Runs only the first captured effect (the layout effect that tracks the active session). */
function runLayoutEffects(): void {
  fake.effects.find(Boolean)?.();
}

let previousCleanup: (() => void) | undefined;

function runEffect(): (() => void) | undefined {
  // Slot order in the hook: layout effect 16, fetch effect 17, trust-sync
  // subscription effect 18. Drive layout + fetch here; subscription is
  // driven explicitly by the reconciliation tests. Re-running effects
  // first cleans up the previous fetch effect, like a deps change does.
  previousCleanup?.();
  fake.effects[16]?.();
  const cleanup = fake.effects[17]?.() as (() => void) | undefined;
  previousCleanup = typeof cleanup === 'function' ? cleanup : undefined;
  return previousCleanup;
}

let subscriptionCleanup: (() => void) | undefined;

function runSubscriptionEffects(): (() => void) | undefined {
  const cleanup = fake.effects[18]?.() as (() => void) | undefined;
  subscriptionCleanup = typeof cleanup === 'function' ? cleanup : undefined;
  return subscriptionCleanup;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tree: { name: 'workspace', path: '.', type: 'directory', size: null, children: [] },
    instructionsFile: 'AGENTS.md',
    workspace: '/ws/a',
    trusted: false,
    instructions: { global: null, root: 'AGENTS.md', nested: [], rules: [] },
    ...overrides,
  };
}

beforeEach(() => {
  previousCleanup = undefined;
  // Subscriptions live in the workspace-trust module, outside the fake
  // React slots: unsubscribe the previous test's listener before resetting.
  subscriptionCleanup?.();
  subscriptionCleanup = undefined;
  fake.states = [];
  fake.setters = [];
  fake.refs = [];
  fake.effects = [];
  fake.cursor = 0;
  fake.effectCalls = 0;
  fake.apiCalls = [];
});

describe('useWorkspacePanelData', () => {
  it('loads tree, instructions, and trust for the session', async () => {
    usePanel('session-1');
    runEffect();
    expect(fake.apiCalls).toHaveLength(1);
    expect(fake.apiCalls[0]!.path).toBe('/api/workspace?sessionId=session-1');

    fake.apiCalls[0]!.resolve(payload());
    await flush();
    const loaded = usePanel('session-1');
    expect(loaded.instructionsFile).toBe('AGENTS.md');
    expect(loaded.instructionsSummary?.root).toBe('AGENTS.md');
    expect(loaded.trusted).toBe(false);
    expect(loaded.loading).toBe(false);
    expect(loaded.error).toBeNull();

    // A refresh payload without a trusted field fails closed to untrusted.
    loaded.refresh();
    fake.apiCalls[1]!.resolve(payload({ trusted: undefined }));
    await flush();
    expect(usePanel('session-1').trusted).toBe(false);

    // A bare refresh payload clears the optional instruction fields.
    usePanel('session-1').refresh();
    fake.apiCalls[2]!.resolve({ tree: { name: 'bare' } });
    await flush();
    const bare = usePanel('session-1');
    expect(bare.instructionsFile).toBeNull();
    expect(bare.instructionsSummary).toBeNull();
  });

  it('applies defaults when the effect payload omits optional fields', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve({ tree: { name: 'bare' } });
    await flush();
    const loaded = usePanel('session-1');
    expect(loaded.instructionsFile).toBeNull();
    expect(loaded.instructionsSummary).toBeNull();
    // No workspace reported: trust has nothing to bind to, so it stays
    // unknown rather than defaulting to a guessed value.
    expect(loaded.workspace).toBeNull();
    expect(loaded.trusted).toBeNull();
  });

  it('ignores a rejection landing after cleanup and falls back for non-Error rejections', async () => {
    usePanel('session-1');
    const cleanup = runEffect();
    cleanup?.();
    fake.apiCalls[0]!.reject(new Error('late failure'));
    await flush();
    expect(usePanel('session-1').error).toBeNull();

    usePanel('session-1');
    runEffect();
    fake.apiCalls[1]!.reject('string failure');
    await flush();
    expect(usePanel('session-1').error).toBe('Failed to load workspace');
  });

  it('surfaces read failures as error state and still clears loading', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.reject(new Error('boom'));
    await flush();
    const failed = usePanel('session-1');
    expect(failed.error).toBe('boom');
    expect(failed.loading).toBe(false);
    expect(failed.trusted).toBeNull();
  });

  it('does not fetch without a session or while disabled', async () => {
    usePanel(null);
    runEffect();
    usePanel(null).refresh();
    usePanel('session-1', false);
    runEffect();
    expect(fake.apiCalls).toEqual([]);
    await flush();
    expect(fake.apiCalls).toEqual([]);
  });

  it('keeps an optimistic trust mutation over a stale read landing later', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ trusted: true }));
    await flush();

    const started = usePanel('session-1');
    started.refresh();
    const mutationId = started.onTrustStart('session-1', '/ws/a', false);
    expect(usePanel('session-1').trusted).toBe(false);

    // The refresh started before the mutation resolves with trusted:true;
    // it must not overwrite the optimistic value.
    fake.apiCalls[1]!.resolve(payload({ trusted: true }));
    await flush();
    expect(usePanel('session-1').trusted).toBe(false);

    // Settling with a mismatched id or session is a no-op.
    usePanel('session-1').onTrustSettled('session-1', mutationId + 1, true);
    usePanel('session-1').onTrustSettled('other-session', mutationId, true);
    expect(usePanel('session-1').trusted).toBe(false);

    usePanel('session-1').onTrustSettled('session-1', mutationId, false);
    expect(usePanel('session-1').trusted).toBe(false);

    // Starting a mutation for another session does not touch this state.
    usePanel('session-1').onTrustStart('other-session', '/ws/a', true);
    expect(usePanel('session-1').trusted).toBe(false);
  });

  it('ignores a superseded refresh result', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ tree: { name: 'first' } }));
    await flush();

    const loaded = usePanel('session-1');
    loaded.refresh();
    loaded.refresh();
    // Resolve the newer refresh first, then the stale one.
    fake.apiCalls[2]!.resolve(payload({ tree: { name: 'second' } }));
    await flush();
    fake.apiCalls[1]!.resolve(payload({ tree: { name: 'stale' } }));
    await flush();

    const after = usePanel('session-1');
    expect((after.tree as unknown as { name: string }).name).toBe('second');
    expect(after.loading).toBe(false);
  });

  it('ignores an in-flight refresh from session A resolving after a render for session B', async () => {
    usePanel('session-a');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ tree: { name: 'a-tree' }, trusted: false }));
    await flush();

    // Refresh for A starts, then the hook renders for B before B's effect
    // runs: the coordinator still names A as its session, so only the
    // active-session guard can reject A's late refresh.
    const sessionA = usePanel('session-a');
    sessionA.refresh();
    usePanel('session-b');
    runLayoutEffects();
    fake.apiCalls[1]!.resolve(
      payload({ tree: { name: 'a-refresh' }, trusted: true, instructionsFile: 'STALE.md' }),
    );
    await flush();

    const duringB = usePanel('session-b');
    expect((duringB.tree as unknown as { name: string }).name).toBe('a-tree');
    expect(duringB.instructionsFile).toBe('AGENTS.md');
    expect(duringB.trusted).toBeNull();
    expect(duringB.loading).toBe(true);

    // B's own load then applies normally.
    runEffect();
    fake.apiCalls[2]!.resolve(payload({ tree: { name: 'b-tree' }, trusted: true }));
    await flush();
    const loadedB = usePanel('session-b');
    expect((loadedB.tree as unknown as { name: string }).name).toBe('b-tree');
    expect(loadedB.trusted).toBe(true);
    expect(loadedB.loading).toBe(false);
  });

  it('ignores a stale refresh rejection from the previous session', async () => {
    usePanel('session-a');
    runEffect();
    fake.apiCalls[0]!.resolve(payload());
    await flush();

    const sessionA = usePanel('session-a');
    sessionA.refresh();
    usePanel('session-b');
    runLayoutEffects();
    fake.apiCalls[1]!.reject(new Error('stale refresh failure'));
    await flush();

    const duringB = usePanel('session-b');
    expect(duringB.error).toBeNull();
    expect(duringB.loading).toBe(true);
  });

  it('treats trust callbacks for a stale session as no-ops', async () => {
    usePanel('session-a');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ trusted: false }));
    await flush();

    const sessionA = usePanel('session-a');
    usePanel('session-b');
    runLayoutEffects();

    // A's callbacks arriving after the switch changed nothing and never
    // touch the coordinator (id 0 matches no pending mutation).
    expect(sessionA.onTrustStart('session-a', '/ws/a', true)).toBe(0);
    sessionA.onTrustSettled('session-a', 1, true);
    expect(usePanel('session-b').trusted).toBeNull();

    // The active session's mutation still begins and applies once its
    // workspace is displayed.
    runEffect();
    fake.apiCalls[1]!.resolve(payload({ workspace: '/ws/b', trusted: true }));
    await flush();
    const mutationId = usePanel('session-b').onTrustStart('session-b', '/ws/b', false);
    expect(mutationId).toBeGreaterThan(0);
    expect(usePanel('session-b').trusted).toBe(false);
  });

  it('binds trust to its session: switching hides the old value and ignores its late read', async () => {
    usePanel('session-a');
    const cleanupA = runEffect();

    // Switch sessions: cleanup runs, then the new session renders with no
    // trust loaded for it yet.
    cleanupA?.();
    expect(usePanel('session-b').trusted).toBeNull();
    runEffect();
    expect(usePanel('session-b').trusted).toBeNull();

    fake.apiCalls[1]!.resolve(payload({ trusted: true }));
    await flush();
    expect(usePanel('session-b').trusted).toBe(true);

    // The previous session's read resolving late changes nothing.
    fake.apiCalls[0]!.resolve(payload({ trusted: false }));
    await flush();
    expect(usePanel('session-b').trusted).toBe(true);
  });

  it('clears error state when a refresh succeeds after a failed load', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.reject(new Error('boom'));
    await flush();
    expect(usePanel('session-1').error).toBe('boom');

    usePanel('session-1').refresh();
    fake.apiCalls[1]!.resolve(payload({ trusted: true }));
    await flush();
    const refreshed = usePanel('session-1');
    expect(refreshed.error).toBeNull();
    expect(refreshed.trusted).toBe(true);
  });

  it('settling with null clears the loaded trust but keeps the workspace', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/a', trusted: true }));
    await flush();
    const loaded = usePanel('session-1');
    expect(loaded.workspace).toBe('/ws/a');

    const mutationId = loaded.onTrustStart('session-1', '/ws/a', false);
    loaded.onTrustSettled('session-1', mutationId, null);
    const settled = usePanel('session-1');
    expect(settled.trusted).toBeNull();
    expect(settled.workspace).toBe('/ws/a');
    // The unknown outcome schedules a revalidation read automatically.
    expect(fake.apiCalls).toHaveLength(2);
    fake.apiCalls[1]!.resolve(payload({ workspace: '/ws/a', trusted: true }));
    await flush();
    expect(usePanel('session-1').trusted).toBe(true);
  });

  it('applies a trust change published by another session on the same workspace', async () => {
    usePanel('session-a');
    runEffect();
    runSubscriptionEffects();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/shared', trusted: true }));
    await flush();
    expect(usePanel('session-a').trusted).toBe(true);

    publishWorkspaceTrustChange('session-b', '/ws/shared', false);
    await flush();
    expect(usePanel('session-a').trusted).toBe(false);

    // Changes for other workspaces are ignored.
    publishWorkspaceTrustChange('session-b', '/ws/other', true);
    await flush();
    expect(usePanel('session-a').trusted).toBe(false);
  });

  it('marks trust unknown and revalidates when another session publishes an unknown outcome', async () => {
    usePanel('session-a');
    runEffect();
    runSubscriptionEffects();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/shared', trusted: true }));
    await flush();
    expect(usePanel('session-a').trusted).toBe(true);

    // A manual refresh is in flight when the unknown outcome lands: the
    // panel drops to neutral and starts exactly one revalidation read.
    usePanel('session-a').refresh();
    publishWorkspaceTrustChange('session-b', '/ws/shared', null);
    await flush();
    expect(usePanel('session-a').trusted).toBeNull();
    expect(fake.apiCalls).toHaveLength(3);

    // The superseded in-flight read cannot restore the old value.
    fake.apiCalls[1]!.resolve(payload({ workspace: '/ws/shared', trusted: true }));
    await flush();
    expect(usePanel('session-a').trusted).toBeNull();

    // The revalidation read applies the authoritative server value.
    fake.apiCalls[2]!.resolve(payload({ workspace: '/ws/shared', trusted: false }));
    await flush();
    expect(usePanel('session-a').trusted).toBe(false);
  });

  it('schedules a follow-up read when an unknown publish races the initial read', async () => {
    usePanel('session-1');
    runEffect();
    // Unknown outcome lands while the first read is still in flight: no
    // previous workspace is bound yet, but a follow-up read must schedule.
    publishWorkspaceTrustChange('session-b', '/ws/a', null);
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/a', trusted: true }));
    await flush();
    expect(usePanel('session-1').trusted).toBeNull();
    expect(fake.apiCalls).toHaveLength(2);

    fake.apiCalls[1]!.resolve(payload({ workspace: '/ws/a', trusted: false }));
    await flush();
    expect(usePanel('session-1').trusted).toBe(false);
  });

  it('ignores an external publish while a local mutation is pending', async () => {
    usePanel('session-a');
    runEffect();
    runSubscriptionEffects();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/shared', trusted: true }));
    await flush();

    const started = usePanel('session-a');
    const mutationId = started.onTrustStart('session-a', '/ws/shared', false);
    publishWorkspaceTrustChange('session-b', '/ws/shared', true);
    await flush();
    expect(usePanel('session-a').trusted).toBe(false);

    started.onTrustSettled('session-a', mutationId, false);
    expect(usePanel('session-a').trusted).toBe(false);
  });

  it('reconciles a stale in-flight read to the latest published trust', async () => {
    usePanel('session-a');
    runEffect();
    // Another session commits while this read is in flight.
    publishWorkspaceTrustChange('session-b', '/ws/shared', false);
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/shared', trusted: true }));
    await flush();
    expect(usePanel('session-a').trusted).toBe(false);
  });

  it('external publish invalidates trust application for in-flight reads', async () => {
    usePanel('session-a');
    runEffect();
    runSubscriptionEffects();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/shared', trusted: true }));
    await flush();
    expect(usePanel('session-a').trusted).toBe(true);

    // A refresh starts, then an external commit lands before it resolves:
    // the refresh must not overwrite the published value.
    usePanel('session-a').refresh();
    publishWorkspaceTrustChange('session-b', '/ws/shared', false);
    fake.apiCalls[1]!.resolve(payload({ workspace: '/ws/shared', trusted: true }));
    await flush();
    expect(usePanel('session-a').trusted).toBe(false);
  });

  it('ignores the first A read after an A-B-A session round trip', async () => {
    usePanel('session-a');
    runEffect();
    usePanel('session-b');
    runEffect();
    usePanel('session-a');
    runEffect();

    // Newest A read resolves first and applies.
    fake.apiCalls[2]!.resolve(
      payload({ workspace: '/ws/a', tree: { name: 'a-new' }, trusted: true }),
    );
    await flush();
    expect((usePanel('session-a').tree as unknown as { name: string }).name).toBe('a-new');

    // The original A read (same read id under a reset sequence) is stale.
    fake.apiCalls[0]!.resolve(
      payload({ workspace: '/ws/a', tree: { name: 'a-old' }, trusted: false }),
    );
    await flush();
    const after = usePanel('session-a');
    expect((after.tree as unknown as { name: string }).name).toBe('a-new');
    expect(after.trusted).toBe(true);
  });

  it('hides the old workspace trust when a read moves the session to a new workspace while blocked', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/a', trusted: true }));
    await flush();
    expect(usePanel('session-1').trusted).toBe(true);

    const started = usePanel('session-1');
    const mutationId = started.onTrustStart('session-1', '/ws/a', false);
    started.refresh();
    // The refresh reports a moved workspace; its trust cannot apply while
    // the mutation is pending, so the old A value must not carry forward.
    fake.apiCalls[1]!.resolve(payload({ workspace: '/ws/b', trusted: true }));
    await flush();
    const moved = usePanel('session-1');
    expect(moved.workspace).toBe('/ws/b');
    expect(moved.trusted).toBeNull();
    // While the mutation is pending, no auto-revalidation read starts.
    expect(fake.apiCalls).toHaveLength(2);

    // Settling the A mutation clears pending, does not apply A's result,
    // and revalidates the current workspace, whose trust then applies.
    moved.onTrustSettled('session-1', mutationId, true);
    expect(fake.apiCalls).toHaveLength(3);
    fake.apiCalls[2]!.resolve(payload({ workspace: '/ws/b', trusted: false }));
    await flush();
    const revalidated = usePanel('session-1');
    expect(revalidated.workspace).toBe('/ws/b');
    expect(revalidated.trusted).toBe(false);
  });

  it('settles a same-workspace mutation normally after a refresh', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/a', trusted: true }));
    await flush();

    const started = usePanel('session-1');
    const mutationId = started.onTrustStart('session-1', '/ws/a', false);
    expect(usePanel('session-1').trusted).toBe(false);
    started.onTrustSettled('session-1', mutationId, false);
    expect(usePanel('session-1').trusted).toBe(false);
    expect(fake.apiCalls).toHaveLength(1);
  });

  it('keeps tree and clears loading when the current refresh rejects', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ trusted: true }));
    await flush();

    usePanel('session-1').refresh();
    fake.apiCalls[1]!.reject(new Error('refresh failed'));
    await flush();
    const after = usePanel('session-1');
    expect(after.error).toBeNull();
    expect(after.loading).toBe(false);
    expect(after.trusted).toBe(true);
  });

  it('ignores a published change arriving before any workspace load', async () => {
    usePanel('session-1');
    runSubscriptionEffects();
    publishWorkspaceTrustChange('session-9', '/ws/a', false);
    await flush();
    expect(usePanel('session-1').trusted).toBeNull();

    runEffect();
    fake.apiCalls[0]!.resolve(payload({ trusted: true }));
    await flush();
    expect(usePanel('session-1').trusted).toBe(true);
  });

  it('clears pending on settle after the active session moved, without applying', async () => {
    usePanel('session-a');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/a', trusted: true }));
    await flush();

    const startedA = usePanel('session-a');
    const mutationId = startedA.onTrustStart('session-a', '/ws/a', false);
    expect(mutationId).toBeGreaterThan(0);

    // Render for B and commit its layout effect, but do not run B's read
    // effect yet: the coordinator still names A, so A's settle clears
    // pending there and then stops at the active-session guard.
    usePanel('session-b');
    runLayoutEffects();
    startedA.onTrustSettled('session-a', mutationId, true);
    expect(usePanel('session-b').trusted).toBeNull();
  });

  it('revalidates automatically when a stale read moves workspace with no mutation pending', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ workspace: '/ws/a', trusted: true }));
    await flush();
    expect(usePanel('session-1').trusted).toBe(true);

    // A refresh starts, then a mutation starts and settles unknown, which
    // makes the refresh token's trust revision stale.
    const started = usePanel('session-1');
    started.refresh();
    const mutationId = started.onTrustStart('session-1', '/ws/a', false);
    started.onTrustSettled('session-1', mutationId, null);
    expect(usePanel('session-1').trusted).toBeNull();

    // Settling unknown already scheduled a revalidation read, superseding
    // the stale refresh: resolving the stale refresh (moved workspace B)
    // applies nothing, and the revalidation read governs.
    expect(fake.apiCalls).toHaveLength(3);
    fake.apiCalls[1]!.resolve(payload({ workspace: '/ws/b', trusted: true }));
    await flush();
    const moved = usePanel('session-1');
    expect(moved.workspace).toBe('/ws/a');
    expect(moved.trusted).toBeNull();
    expect(fake.apiCalls).toHaveLength(3);

    fake.apiCalls[2]!.resolve(payload({ workspace: '/ws/b', trusted: false }));
    await flush();
    const revalidated = usePanel('session-1');
    expect(revalidated.workspace).toBe('/ws/b');
    expect(revalidated.trusted).toBe(false);
  });

  it('settles a mutation started before any workspace load without inventing one', async () => {
    const started = usePanel('session-1');
    runLayoutEffects();
    const mutationId = started.onTrustStart('session-1', null, true);
    started.onTrustSettled('session-1', mutationId, true);
    const settled = usePanel('session-1');
    expect(settled.workspace).toBeNull();
    expect(settled.trusted).toBeNull();
  });

  it('sets loading on an effect re-read and a superseded read cannot clear it', async () => {
    usePanel('session-1');
    runEffect();
    fake.apiCalls[0]!.resolve(payload({ trusted: true }));
    await flush();
    expect(usePanel('session-1').loading).toBe(false);

    // Version-triggered re-read: loading true until the current read lands.
    usePanel('session-1', true, 2);
    runEffect();
    expect(usePanel('session-1', true, 2).loading).toBe(true);

    // A newer re-read supersedes it; the superseded resolution must not
    // clear loading for the newer read.
    usePanel('session-1', true, 3);
    runEffect();
    fake.apiCalls[1]!.resolve(payload({ trusted: true }));
    await flush();
    expect(usePanel('session-1', true, 3).loading).toBe(true);

    fake.apiCalls[2]!.resolve(payload({ trusted: true }));
    await flush();
    expect(usePanel('session-1', true, 3).loading).toBe(false);
  });
});
