import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';

// Minimal fake React: the node test environment has no DOM renderer, so
// hooks run against positional ref/state slots that persist for the
// single render each test performs. Callbacks close over those slots.
const slots = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  states: [] as Array<{ value: unknown }>,
  refIndex: 0,
  stateIndex: 0,
}));

vi.mock('react', () => ({
  useRef: (init: unknown) => {
    const index = slots.refIndex;
    slots.refIndex += 1;
    slots.refs[index] ??= { current: init };
    return slots.refs[index];
  },
  useState: (init: unknown) => {
    const index = slots.stateIndex;
    slots.stateIndex += 1;
    slots.states[index] ??= { value: init };
    const slot = slots.states[index]!;
    return [
      slot.value,
      (next: unknown) => {
        slot.value =
          typeof next === 'function' ? (next as (p: unknown) => unknown)(slot.value) : next;
      },
    ];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (callback: () => void) => {
    callback();
  },
}));

import { useSessionMode } from '@/components/app-shell/use-session-mode';

function detail(mode: PermissionMode): SessionDetail {
  return {
    id: 's1',
    title: 't',
    status: 'idle',
    model: 'm',
    providerId: 'p',
    permissionMode: mode,
    createdAt: '2026-01-01T00:00:00.001Z',
    updatedAt: '2026-01-01T00:00:00.001Z',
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
  } as SessionDetail;
}

interface Harness {
  api: ReturnType<typeof useSessionMode>;
  session: () => SessionDetail | null;
  summaries: () => SessionSummary[];
  activeRef: { current: string | null };
  mode: () => PermissionMode;
}

function useModeHarness(activeId: string | null): Harness {
  const sessionHolder: { current: SessionDetail | null } = { current: detail('plan') };
  const summariesHolder: { current: SessionSummary[] } = {
    current: [{ ...detail('plan') } as SessionSummary],
  };
  const activeRef: { current: string | null } = { current: activeId };
  const api = useSessionMode({
    activeSessionRef: activeRef,
    session: sessionHolder.current,
    sessions: summariesHolder.current,
    setSession: (updater) => {
      sessionHolder.current = updater(sessionHolder.current);
    },
    setSessions: (updater) => {
      summariesHolder.current = updater(summariesHolder.current);
    },
    showToast: () => undefined,
  });
  return {
    api,
    session: () => sessionHolder.current,
    summaries: () => summariesHolder.current,
    activeRef,
    // api.mode is the value from the single captured render; the fake
    // state slot holds the live value setVisibleMode writes.
    mode: () => slots.states[0]?.value as PermissionMode,
  };
}

describe('useSessionMode clampToAllowedModes source', () => {
  beforeEach(() => {
    slots.refs = [];
    slots.states = [];
    slots.refIndex = 0;
    slots.stateIndex = 0;
  });

  it('restores the raw active-session mode when allowed modes re-expand', () => {
    const h = useModeHarness('s1');
    h.api.seedFromSession(
      { id: 's1', permissionMode: 'plan', updatedAt: '2026-01-01T00:00:00.001Z' },
      { activate: true },
    );
    expect(h.mode()).toBe('plan');
    h.api.clampToAllowedModes(['auto']);
    expect(h.session()?.permissionMode).toBe('auto');
    expect(h.summaries()[0]?.permissionMode).toBe('auto');
    h.api.clampToAllowedModes(['auto', 'plan']);
    expect(h.session()?.permissionMode).toBe('plan');
    expect(h.summaries()[0]?.permissionMode).toBe('plan');
    expect(h.mode()).toBe('plan');
  });

  it('restores the stored no-session selection when allowed modes re-expand', async () => {
    const h = useModeHarness(null);
    await h.api.changeMode('plan');
    expect(h.mode()).toBe('plan');
    h.api.clampToAllowedModes(['auto']);
    expect(h.mode()).toBe('auto');
    h.api.clampToAllowedModes(['auto', 'plan']);
    expect(h.mode()).toBe('plan');
  });
});
