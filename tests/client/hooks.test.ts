import { afterEach, describe, expect, it, vi } from 'vitest';

// The node test environment has no DOM renderer, so the hook is exercised
// against a minimal fake React: useState returns a capturing setter and
// useEffect hands its callback to the test, which then drives the interval
// and cleanup exactly as React would.
const fakeReact = vi.hoisted(() => ({
  effectCallback: null as null | (() => void),
  setTick: vi.fn(),
}));

vi.mock('react', () => ({
  useState: () => [0, fakeReact.setTick],
  useEffect: (callback: () => void) => {
    fakeReact.effectCallback = callback;
  },
}));

import { localId, useRelativeTick } from '@/lib/client/hooks';

describe('localId', () => {
  it('uses crypto.randomUUID when available', () => {
    const id = localId();
    expect(id).toMatch(/^local-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(localId('msg')).toMatch(/^msg-/);
    expect(localId()).not.toBe(localId());
  });

  it('falls back to time plus randomness without randomUUID', () => {
    const original = crypto.randomUUID;
    try {
      (crypto as { randomUUID?: unknown }).randomUUID = undefined;
      expect(localId('fb')).toMatch(/^fb-\d+-[0-9a-z]+$/);
    } finally {
      (crypto as { randomUUID?: unknown }).randomUUID = original;
    }
  });
});

describe('useRelativeTick', () => {
  afterEach(() => {
    vi.useRealTimers();
    fakeReact.setTick.mockClear();
    fakeReact.effectCallback = null;
  });

  it('ticks on the interval and cleans up on unmount', () => {
    vi.useFakeTimers();
    expect(useRelativeTick(1000)).toBe(0);
    const cleanup = fakeReact.effectCallback?.() as (() => void) | undefined;
    vi.advanceTimersByTime(1000);
    expect(fakeReact.setTick).toHaveBeenCalledTimes(1);
    const updater = fakeReact.setTick.mock.calls[0]?.[0] as (value: number) => number;
    expect(updater(41)).toBe(42);
    cleanup?.();
    vi.advanceTimersByTime(3000);
    expect(fakeReact.setTick).toHaveBeenCalledTimes(1);
  });
});
