'use client';

import { useEffect, useState } from 'react';

/**
 * Re-renders consumers on an interval so relative timestamps ("2m ago") stay
 * honest instead of freezing at mount time.
 */
export function useRelativeTick(intervalMs = 30_000): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return tick;
}

/** crypto.randomUUID with a fallback for non-secure contexts. */
export function localId(prefix = 'local'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
