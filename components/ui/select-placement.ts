// The menu flips above its trigger only when the space below cannot fit it
// and the space above is larger, and its height is capped to the chosen side
// so it never extends past the viewport (the app shell does not scroll).
export const MENU_MAX_HEIGHT = 256;
const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;

// Beside the hovered row, preferring the right side and shrinking to the
// available width down to a readable floor before falling back to the left.
export function computeTooltipPlacement(text: string, rect: DOMRect) {
  const tipMaxWidth = 280;
  const tipMinWidth = 180;
  const gap = 8;
  const availableRight = window.innerWidth - VIEWPORT_MARGIN - (rect.right + gap);
  const availableLeft = rect.left - gap - VIEWPORT_MARGIN;
  // Both sides below the readable floor (the row spans nearly the whole
  // viewport): fall back to a readable width; the clamp below keeps it
  // inside the viewport.
  const fallbackWidth = Math.min(tipMinWidth, Math.max(window.innerWidth - VIEWPORT_MARGIN * 2, 0));
  let width: number;
  let left: number;
  if (availableRight >= tipMinWidth) {
    width = Math.min(tipMaxWidth, availableRight);
    left = rect.right + gap;
  } else if (availableLeft >= tipMinWidth) {
    width = Math.min(tipMaxWidth, availableLeft);
    left = rect.left - gap - width;
  } else if (availableRight >= availableLeft) {
    width = fallbackWidth;
    left = rect.right + gap;
  } else {
    width = fallbackWidth;
    left = rect.left - gap - width;
  }
  left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - VIEWPORT_MARGIN - width));
  const charsPerLine = Math.max(1, Math.floor((width - 20) / 5.5));
  const estimatedHeight = Math.ceil(text.length / charsPerLine) * 18 + 14;
  const top = Math.max(
    VIEWPORT_MARGIN,
    Math.min(rect.top, window.innerHeight - VIEWPORT_MARGIN - estimatedHeight),
  );
  return { left, top, width };
}

export function computePlacement(rect: DOMRect, desiredHeight: number) {
  const spaceBelow = window.innerHeight - VIEWPORT_MARGIN - (rect.bottom + MENU_GAP);
  const spaceAbove = rect.top - MENU_GAP - VIEWPORT_MARGIN;
  const up = desiredHeight > spaceBelow && spaceAbove > spaceBelow;
  const available = up ? spaceAbove : spaceBelow;
  return {
    placement: up ? ('up' as const) : ('down' as const),
    maxHeight: Math.max(0, Math.min(MENU_MAX_HEIGHT, available)),
  };
}
