import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeTooltipPlacement } from '@/components/ui/select-placement';

function rect(left: number, right: number, top = 100, bottom = 128): DOMRect {
  return { left, right, top, bottom, width: right - left, height: bottom - top } as DOMRect;
}

function stubViewport(innerWidth: number, innerHeight: number): void {
  vi.stubGlobal('window', { innerWidth, innerHeight });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('computeTooltipPlacement', () => {
  it('prefers the right side at full readable width on desktop', () => {
    stubViewport(1440, 900);
    expect(computeTooltipPlacement('Plan mode', rect(100, 300))).toEqual({
      left: 308,
      top: 100,
      width: 280,
    });
  });

  it('flips to the left side when the right side is too narrow', () => {
    stubViewport(1440, 900);
    expect(computeTooltipPlacement('Plan mode', rect(1200, 1400))).toEqual({
      left: 912,
      top: 100,
      width: 280,
    });
  });

  it('keeps a readable width when the row spans nearly the whole viewport', () => {
    stubViewport(390, 844);
    // Both sides are below the readable floor; the width must not collapse
    // to zero and the clamped left edge keeps it inside the viewport.
    expect(computeTooltipPlacement('Plan mode', rect(8, 382))).toEqual({
      left: 202,
      top: 100,
      width: 180,
    });
    expect(computeTooltipPlacement('Plan mode', rect(100, 390))).toEqual({
      left: 8,
      top: 100,
      width: 180,
    });
  });
});
