'use client';

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { SlashCommand } from '@/lib/client/slash';
import { cx } from '@/lib/utils';

export interface SlashCommandMenuProps {
  mode: 'suggestions' | 'help';
  commands: SlashCommand[];
  activeIndex?: number;
  idPrefix?: string;
  onSelect: (command: SlashCommand) => void;
  onHover?: (index: number) => void;
  onClose?: () => void;
}

export function SlashCommandMenu({
  mode,
  commands,
  activeIndex = 0,
  idPrefix,
  onSelect,
  onHover,
  onClose,
}: SlashCommandMenuProps) {
  const help = mode === 'help';
  const containerRef = useRef<HTMLDivElement>(null);

  // Keep the keyboard-active row inside the visible window without moving
  // focus out of the textarea; already-visible rows do not scroll.
  useEffect(() => {
    if (help) return;
    const container = containerRef.current;
    const row = container?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!container || !row) return;
    const containerRect = container.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.bottom > containerRect.bottom) {
      container.scrollTop += rowRect.bottom - containerRect.bottom;
    } else if (rowRect.top < containerRect.top) {
      container.scrollTop -= containerRect.top - rowRect.top;
    }
  }, [help, activeIndex, commands]);

  return (
    <div
      ref={containerRef}
      id={idPrefix ? `${idPrefix}-listbox` : undefined}
      role={help ? 'dialog' : 'listbox'}
      aria-label={help ? 'Slash commands' : 'Slash command suggestions'}
      className="border-line-strong bg-surface max-h-[min(20rem,calc(100dvh-220px))] overflow-y-auto rounded-xl border shadow-2xl"
    >
      {help ? (
        <div className="border-line flex items-center justify-between border-b px-3 py-2">
          <span className="text-muted-2 font-mono text-[10px] tracking-widest uppercase">
            Slash commands
          </span>
          <button
            type="button"
            aria-label="Close slash commands"
            onClick={onClose}
            className="text-muted-2 hover:bg-surface-3 hover:text-fg rounded p-1 transition-colors"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}
      <div className="py-1">
        {commands.map((command, index) => {
          const active = !help && index === activeIndex;
          return (
            <button
              key={command.name}
              type="button"
              id={idPrefix ? `${idPrefix}-${command.name}` : undefined}
              role={help ? undefined : 'option'}
              aria-selected={help ? undefined : active}
              tabIndex={help ? undefined : -1}
              onMouseDown={help ? undefined : (event) => event.preventDefault()}
              onMouseEnter={() => onHover?.(index)}
              onClick={() => onSelect(command)}
              className={cx(
                'flex w-full items-baseline gap-2 px-3 py-1.5 text-left transition-colors',
                active ? 'bg-lime/10' : 'hover:bg-surface-3',
              )}
            >
              <span className={cx('shrink-0 font-mono text-xs', active ? 'text-lime' : 'text-fg')}>
                /{command.name}
                {command.args ? <span className="text-muted-2"> {command.args}</span> : null}
              </span>
              <span className="text-muted min-w-0 flex-1 text-xs leading-snug">
                {command.description}
              </span>
            </button>
          );
        })}
        {commands.length === 0 ? (
          <p className="text-muted-2 px-3 py-2 text-xs">No matching commands</p>
        ) : null}
      </div>
    </div>
  );
}
