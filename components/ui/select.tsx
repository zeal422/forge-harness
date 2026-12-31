'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';
import { filterSelectOptions, shouldShowSelectFilter } from '@/lib/client/select-filter';
import { cx } from '@/lib/utils';
import { computePlacement, computeTooltipPlacement, MENU_MAX_HEIGHT } from './select-placement';

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  tooltip?: string;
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
  // Default md (36px) matches composer controls; dense panels pass sm.
  size = 'md',
  align = 'left',
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [placement, setPlacement] = useState<'down' | 'up'>('down');
  const [menuMaxHeight, setMenuMaxHeight] = useState(MENU_MAX_HEIGHT);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const [tooltip, setTooltip] = useState<{
    key: string;
    text: string;
    left: number;
    top: number;
    width: number;
  } | null>(null);
  const tooltipId = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const describedByBase = `${useId().replace(/[^A-Za-z0-9_-]/g, '')}-desc`;
  const filterInputId = `${describedByBase}-filter`;
  const filterable = shouldShowSelectFilter(options.length);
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
  const clearTooltip = useCallback(() => {
    tooltipAnchorRef.current = null;
    tooltipStateRef.current = null;
    setTooltip(null);
  }, []);

  // Every close path funnels here so a stale query never survives reopening.
  // Stable identity keeps the open-menu listener effect from re-registering
  // on every render.
  const closeMenu = useCallback(() => {
    clearTooltip();
    setFilterQuery('');
    setOpen(false);
  }, [clearTooltip]);

  // Selection closes the menu; focus returns to the trigger because the
  // unmounting menu would otherwise drop it to the body.
  const selectOption = (value: string) => {
    onChange(value);
    closeMenu();
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        closeMenu();
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      // An Escape that cancels IME composition must not also close the menu.
      if (event.key === 'Escape' && !event.isComposing) {
        // Unmounting the focused menu would drop focus to the body.
        closeMenu();
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, closeMenu]);

  useEffect(() => {
    if (!open) return;
    const selected = menuRef.current?.querySelector<HTMLButtonElement>('[data-selected="true"]');
    if (filterable) {
      // Long lists: the filter takes focus so typing starts the search, and
      // the selected row scrolls into view behind it on reopening.
      filterInputRef.current?.focus();
      selected?.scrollIntoView({ block: 'nearest' });
      return;
    }
    (selected ?? menuRef.current?.querySelector<HTMLButtonElement>('button'))?.focus();
  }, [open, filterable]);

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
      const listbox = listboxRef.current;
      // The shell clips the inner scroller, so its scrollHeight is the capped
      // height; desired height must come from the scroller content instead.
      const headerHeight = filterInputRef.current?.parentElement?.parentElement?.offsetHeight ?? 0;
      const desired = listbox
        ? Math.min(MENU_MAX_HEIGHT, listbox.scrollHeight + headerHeight + 2)
        : MENU_MAX_HEIGHT;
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
    if (open) {
      closeMenu();
      return;
    }
    if (rootRef.current) {
      // Option rows are 32px tall; 14px covers menu padding and borders.
      const estimated = Math.min(MENU_MAX_HEIGHT, options.length * 32 + 14);
      const next = computePlacement(rootRef.current.getBoundingClientRect(), estimated);
      setPlacement(next.placement);
      setMenuMaxHeight(next.maxHeight);
    }
    setOpen(true);
  };

  const selectedOption = options.find((option) => option.value === value);
  const visibleOptions = filterable ? filterSelectOptions(options, filterQuery) : options;
  const triggerSize =
    size === 'sm' ? 'h-8 px-2.5 text-[11px]' : 'h-8 px-2.5 text-[11px] sm:h-9 sm:px-3 sm:text-xs';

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

  const onFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Keys that confirm an IME composition must not select an option.
    if (event.nativeEvent.isComposing) return;
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    );
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      (event.key === 'ArrowDown' ? buttons[0] : buttons[buttons.length - 1])?.focus();
    } else if (event.key === 'Enter') {
      const first = visibleOptions[0];
      if (first) {
        event.preventDefault();
        selectOption(first.value);
      }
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
          style={{ maxHeight: menuMaxHeight }}
          className={cx(
            'border-line-strong absolute z-50 flex max-h-64 min-w-full flex-col overflow-hidden rounded-lg border bg-[#0d1117] shadow-2xl',
            placement === 'up' ? 'bottom-full mb-1' : 'top-full mt-1',
            align === 'right' ? 'right-0' : 'left-0',
            menuClassName,
          )}
        >
          {filterable ? (
            <div className="border-line shrink-0 border-b bg-[#0d1117] px-2 pt-1.5 pb-2">
              <label className="sr-only" htmlFor={filterInputId}>
                Filter options
              </label>
              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="text-muted-2 pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2"
                />
                <input
                  id={filterInputId}
                  ref={filterInputRef}
                  type="search"
                  value={filterQuery}
                  onChange={(event) => setFilterQuery(event.target.value)}
                  onKeyDown={onFilterKeyDown}
                  placeholder="Search..."
                  className="border-line bg-surface-2 text-fg placeholder:text-muted-2 focus-visible:ring-lime/50 h-9 w-full rounded-md border pr-2 pl-7 text-xs focus-visible:ring-2 focus-visible:outline-none"
                />
              </div>
            </div>
          ) : null}
          <div
            ref={listboxRef}
            role="listbox"
            aria-label={ariaLabel}
            className="min-h-0 flex-1 overflow-y-auto py-1.5"
          >
            {visibleOptions.map((option) => {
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
                      selectOption(option.value);
                    }}
                    className={cx(
                      'flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors',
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
                            'font-mono text-[10px]',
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
            {visibleOptions.length === 0 ? (
              <div className="text-muted-2 px-2.5 py-3 text-xs">No matches</div>
            ) : null}
          </div>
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
