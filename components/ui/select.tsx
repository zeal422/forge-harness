'use client';

import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { cx } from '@/lib/utils';

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  tooltip?: string;
}

// The menu flips above its trigger only when the space below cannot fit it
// and the space above is larger, and its height is capped to the chosen side
// so it never extends past the viewport (the app shell does not scroll).
const MENU_MAX_HEIGHT = 256;
const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;

// Beside the hovered row, preferring the right side and shrinking to the
// available width down to a readable floor before falling back to the left.
function computeTooltipPlacement(text: string, rect: DOMRect) {
  const tipMaxWidth = 280;
  const tipMinWidth = 180;
  const gap = 8;
  const availableRight = window.innerWidth - VIEWPORT_MARGIN - (rect.right + gap);
  const availableLeft = rect.left - gap - VIEWPORT_MARGIN;
  let width: number;
  let left: number;
  if (availableRight >= tipMinWidth) {
    width = Math.min(tipMaxWidth, availableRight);
    left = rect.right + gap;
  } else if (availableLeft >= tipMinWidth) {
    width = Math.min(tipMaxWidth, availableLeft);
    left = rect.left - gap - width;
  } else if (availableRight >= availableLeft) {
    width = Math.max(availableRight, 0);
    left = rect.right + gap;
  } else {
    width = Math.max(availableLeft, 0);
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

function computePlacement(rect: DOMRect, desiredHeight: number) {
  const spaceBelow = window.innerHeight - VIEWPORT_MARGIN - (rect.bottom + MENU_GAP);
  const spaceAbove = rect.top - MENU_GAP - VIEWPORT_MARGIN;
  const up = desiredHeight > spaceBelow && spaceAbove > spaceBelow;
  const available = up ? spaceAbove : spaceBelow;
  return {
    placement: up ? ('up' as const) : ('down' as const),
    maxHeight: Math.max(0, Math.min(MENU_MAX_HEIGHT, available)),
  };
}

export interface SelectProps {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  disabled?: boolean;
  className?: string;
  menuClassName?: string;
  title?: string;
  ariaLabel?: string;
  id?: string;
  size?: 'sm' | 'md';
  align?: 'left' | 'right';
}

export function Select({
  value,
  onChange,
  options,
  disabled = false,
  className,
  menuClassName,
  title,
  ariaLabel,
  id,
  size = 'sm',
  align = 'left',
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<'down' | 'up'>('down');
  const [menuMaxHeight, setMenuMaxHeight] = useState(MENU_MAX_HEIGHT);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [tooltip, setTooltip] = useState<{
    key: string;
    text: string;
    left: number;
    top: number;
    width: number;
  } | null>(null);
  const tooltipId = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const describedByBase = `${useId().replace(/[^A-Za-z0-9_-]/g, '')}-desc`;
  // The hovered row is tracked so resize/scroll can re-place its tooltip
  // from current geometry instead of leaving stale viewport coordinates.
  const tooltipAnchorRef = useRef<{ key: string; text: string; el: HTMLElement } | null>(null);

  const tooltipStateRef = useRef<{
    key: string;
    text: string;
    left: number;
    top: number;
    width: number;
  } | null>(null);
  const tooltipRafRef = useRef(0);

  // While a tooltip is visible, track its row every frame and re-place it
  // when layout or viewport geometry changes. One-shot resize/scroll reads
  // can capture transient rects mid-layout; the loop only writes on change.
  const refreshTooltipPlacement = () => {
    const anchor = tooltipAnchorRef.current;
    const menu = menuRef.current;
    if (!anchor) return;
    if (!menu) {
      tooltipAnchorRef.current = null;
      tooltipStateRef.current = null;
      setTooltip(null);
      return;
    }
    const anchorRect = anchor.el.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const visible =
      anchor.el.isConnected &&
      anchorRect.width > 0 &&
      anchorRect.bottom > menuRect.top &&
      anchorRect.top < menuRect.bottom;
    if (!visible) {
      tooltipAnchorRef.current = null;
      tooltipStateRef.current = null;
      setTooltip(null);
      return;
    }
    const next = {
      key: anchor.key,
      text: anchor.text,
      ...computeTooltipPlacement(anchor.text, anchorRect),
    };
    const prev = tooltipStateRef.current;
    if (
      !prev ||
      prev.key !== next.key ||
      prev.text !== next.text ||
      prev.left !== next.left ||
      prev.top !== next.top ||
      prev.width !== next.width
    ) {
      tooltipStateRef.current = next;
      setTooltip(next);
    }
  };
  const startTooltipLoop = () => {
    if (tooltipRafRef.current) return;
    const step = () => {
      tooltipRafRef.current = 0;
      if (!tooltipAnchorRef.current) return;
      refreshTooltipPlacement();
      if (tooltipAnchorRef.current) tooltipRafRef.current = requestAnimationFrame(step);
    };
    tooltipRafRef.current = requestAnimationFrame(step);
  };

  // Hover-only, beside the hovered row, rendered in a body portal (below)
  // so no scroll or backdrop ancestor can clip or offset it.
  const showTooltip = (key: string, text: string, anchor: HTMLElement) => {
    tooltipAnchorRef.current = { key, text, el: anchor };
    const next = {
      key,
      text,
      ...computeTooltipPlacement(text, anchor.getBoundingClientRect()),
    };
    tooltipStateRef.current = next;
    setTooltip(next);
    startTooltipLoop();
  };
  const hideTooltip = (key: string) => {
    if (tooltipAnchorRef.current?.key === key) tooltipAnchorRef.current = null;
    if (tooltipStateRef.current?.key === key) tooltipStateRef.current = null;
    setTooltip((current) => (current?.key === key ? null : current));
  };
  const clearTooltip = () => {
    tooltipAnchorRef.current = null;
    tooltipStateRef.current = null;
    setTooltip(null);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        clearTooltip();
        setOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Unmounting the focused menu would drop focus to the body.
        clearTooltip();
        triggerRef.current?.focus();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const selected = menuRef.current?.querySelector<HTMLButtonElement>('[data-selected="true"]');
    (selected ?? menuRef.current?.querySelector<HTMLButtonElement>('button'))?.focus();
  }, [open]);

  useEffect(
    () => () => {
      cancelAnimationFrame(tooltipRafRef.current);
    },
    [],
  );

  // Correct the click-time estimate with the measured menu height, and keep
  // the menu inside the viewport across resizes and scrolls while open. The
  // tooltip loop above tracks its row across the same geometry changes.
  useEffect(() => {
    if (!open) return;
    const measure = () => {
      const root = rootRef.current;
      if (!root) return;
      const menu = menuRef.current;
      const desired = menu ? Math.min(MENU_MAX_HEIGHT, menu.scrollHeight) : MENU_MAX_HEIGHT;
      const next = computePlacement(root.getBoundingClientRect(), desired);
      setPlacement(next.placement);
      setMenuMaxHeight(next.maxHeight);
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, options]);

  const toggleOpen = () => {
    if (open) clearTooltip();
    if (!open && rootRef.current) {
      // Option rows are 28px tall; 10px covers menu padding and borders.
      const estimated = Math.min(MENU_MAX_HEIGHT, options.length * 28 + 10);
      const next = computePlacement(rootRef.current.getBoundingClientRect(), estimated);
      setPlacement(next.placement);
      setMenuMaxHeight(next.maxHeight);
    }
    setOpen((previous) => !previous);
  };

  const selectedOption = options.find((option) => option.value === value);
  const triggerSize = size === 'sm' ? 'h-7 px-2 text-[10px]' : 'h-8 px-2.5 text-xs';

  const moveFocus = (event: KeyboardEvent<HTMLButtonElement>) => {
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      buttons[Math.min(currentIndex + 1, buttons.length - 1)]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[Math.max(currentIndex - 1, 0)]?.focus();
    }
  };

  return (
    <div ref={rootRef} className={cx('relative', className)}>
      <button
        id={id}
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel ? `${selectedOption?.label ?? value}: ${ariaLabel}` : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={title}
        onClick={toggleOpen}
        className={cx(
          'focus-visible:ring-lime/50 inline-flex w-full items-center justify-between gap-1.5 rounded-md border font-mono transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
          triggerSize,
          open
            ? 'border-lime/60 bg-surface-2 text-fg'
            : 'border-line bg-surface-2 hover:border-lime/40 hover:text-fg text-[#b9c6d2]',
        )}
      >
        <span className="min-w-0 truncate">{selectedOption?.label ?? value}</span>
        <ChevronDown
          className={cx('text-lime h-3 w-3 shrink-0 transition-transform', open && 'rotate-180')}
        />
      </button>

      {open ? (
        <div
          ref={menuRef}
          role="listbox"
          style={{ maxHeight: menuMaxHeight }}
          className={cx(
            'border-line-strong absolute z-50 max-h-64 min-w-full overflow-y-auto rounded-lg border bg-[#0d1117] py-1 shadow-2xl',
            placement === 'up' ? 'bottom-full mb-1' : 'top-full mt-1',
            align === 'right' ? 'right-0' : 'left-0',
            menuClassName,
          )}
        >
          {options.map((option) => {
            const isSelected = option.value === value;
            const describedById = option.tooltip
              ? `${describedByBase}-${option.value.replace(/[^A-Za-z0-9_-]/g, '')}`
              : undefined;
            return (
              <Fragment key={option.value}>
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-describedby={describedById}
                  data-selected={isSelected}
                  onKeyDown={moveFocus}
                  onMouseEnter={(event) => {
                    if (option.tooltip)
                      showTooltip(option.value, option.tooltip, event.currentTarget);
                  }}
                  onMouseLeave={() => hideTooltip(option.value)}
                  onClick={() => {
                    clearTooltip();
                    onChange(option.value);
                    setOpen(false);
                  }}
                  className={cx(
                    'flex w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left text-xs transition-colors',
                    isSelected
                      ? 'bg-lime font-semibold text-[#0b0e05]'
                      : 'hover:bg-lime/10 hover:text-fg text-[#c4d0db]',
                  )}
                >
                  <span className="min-w-0 truncate">{option.label}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {option.hint ? (
                      <span
                        className={cx(
                          'font-mono text-[9px]',
                          isSelected ? 'text-[#0b0e05]/70' : 'text-muted-2',
                        )}
                      >
                        {option.hint}
                      </span>
                    ) : null}
                    {isSelected ? <Check className="h-3 w-3" /> : null}
                  </span>
                </button>
                {option.tooltip ? (
                  <span id={describedById} className="sr-only">
                    {option.tooltip}
                  </span>
                ) : null}
              </Fragment>
            );
          })}
        </div>
      ) : null}

      {tooltip
        ? createPortal(
            <div
              role="tooltip"
              id={tooltipId}
              className="border-line-strong pointer-events-none fixed z-[65] rounded-md border bg-[#10161f] px-2.5 py-1.5 text-[11px] leading-relaxed text-[#d5dee7] shadow-xl"
              style={{ left: tooltip.left, top: tooltip.top, width: tooltip.width }}
            >
              {tooltip.text}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
