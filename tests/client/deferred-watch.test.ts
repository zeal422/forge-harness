import { describe, expect, it } from 'vitest';
import {
  activateDormantWatches,
  dormantTickSkipped,
  markStreamEnded,
  refreshDormantWindowsIfDue,
  streamGenerationEnded,
  type DeferredWatch,
} from '@/components/app-shell/deferred-watch';

function watch(overrides: Partial<DeferredWatch> = {}): DeferredWatch {
  return {
    submissionId: 'sub-1',
    content: 'continue',
    imageData: [],
    settle: () => undefined,
    ticks: 0,
    lastMessages: null,
    lastStatus: null,
    dormant: true,
    dormantSince: 0,
    streamGeneration: 7,
    ...overrides,
  };
}

describe('dormant fallback windows', () => {
  it('records the attempt time when due so a failed fetch is not due again', () => {
    const due = watch({ dormantSince: 0 });
    // Not due just before the window elapses.
    expect(dormantTickSkipped([due], 29_999)).toBe(true);
    expect(refreshDormantWindowsIfDue([due], 29_999)).toBe(false);
    expect(due.dormantSince).toBe(0);
    // Due at the boundary: recording the attempt (done before fetching,
    // so the outcome cannot matter) pushes the next fallback out.
    expect(dormantTickSkipped([due], 30_000)).toBe(false);
    expect(refreshDormantWindowsIfDue([due], 30_000)).toBe(true);
    expect(due.dormantSince).toBe(30_000);
    expect(dormantTickSkipped([due], 30_001)).toBe(true);
    expect(dormantTickSkipped([due], 60_000)).toBe(false);
  });

  it('does not skip while any watch is active', () => {
    const active = watch({ dormant: false, dormantSince: undefined });
    expect(dormantTickSkipped([active], 0)).toBe(false);
    expect(dormantTickSkipped([watch(), active], 0)).toBe(false);
  });
});

describe('generation-scoped activation', () => {
  it('flips only dormant watches owned by the activating stream', () => {
    const own = watch({ submissionId: 'own', streamGeneration: 7 });
    const newer = watch({ submissionId: 'newer', streamGeneration: 9 });
    const active = watch({ submissionId: 'active', dormant: false, streamGeneration: 7 });
    expect(activateDormantWatches([own, newer, active], 7)).toBe(1);
    expect(own.dormant).toBe(false);
    expect(newer.dormant).toBe(true);
    expect(active.dormant).toBe(false);
    expect(activateDormantWatches([newer], 9)).toBe(1);
    expect(newer.dormant).toBe(false);
  });

  it('flips every dormant watch when no generation is given', () => {
    const a = watch({ submissionId: 'a' });
    const b = watch({ submissionId: 'b', streamGeneration: 3 });
    expect(activateDormantWatches([a, b])).toBe(2);
    expect(a.dormant).toBe(false);
    expect(b.dormant).toBe(false);
  });
});

describe('ended stream generations', () => {
  it('marks ended generations so late registrations start active', () => {
    const ended = new Map<string, number>();
    expect(streamGenerationEnded(ended, 's1', 7)).toBe(false);
    markStreamEnded(ended, 's1', 7);
    // The ended generation itself and anything older are over; a newer
    // generation is a live stream whose watches stay dormant.
    expect(streamGenerationEnded(ended, 's1', 7)).toBe(true);
    expect(streamGenerationEnded(ended, 's1', 5)).toBe(true);
    expect(streamGenerationEnded(ended, 's1', 9)).toBe(false);
    expect(streamGenerationEnded(ended, 's1', undefined)).toBe(false);
    expect(streamGenerationEnded(ended, 'other', 7)).toBe(false);
    // Recording an older ending never lowers the mark.
    markStreamEnded(ended, 's1', 3);
    expect(streamGenerationEnded(ended, 's1', 7)).toBe(true);
    markStreamEnded(ended, 's1', 9);
    expect(streamGenerationEnded(ended, 's1', 9)).toBe(true);
  });
});
