'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { cx } from '@/lib/utils';

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

// The menu flips above its trigger only when the space below cannot fit it
// and the space above is larger, and its height is capped to the chosen side
// so it never extends past the viewport (the app shell does not scroll).
const MENU_MAX_HEIGHT = 256;
const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;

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
  size = 'sm',
  align = 'left',
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<'down' | 'up'>('down');
  const [menuMaxHeight, setMenuMaxHeight] = useState(MENU_MAX_HEIGHT);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Unmounting the focused menu would drop focus to the body.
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

  // Correct the click-time estimate with the measured menu height, and keep
  // the menu inside the viewport across resizes and scrolls while open.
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
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel ? `${selectedOption?.label ?? value} — ${ariaLabel}` : undefined}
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
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-selected={isSelected}
                onKeyDown={moveFocus}
                onClick={() => {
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
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
