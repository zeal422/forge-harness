'use client';

import { useState } from 'react';
import { Circle, Plus, Search, Settings2, Trash2 } from 'lucide-react';
import type { SessionSummary } from '@/lib/types';
import { cx, relativeTime } from '@/lib/utils';
import { useRelativeTick } from '@/lib/client/hooks';
import { Button } from './ui';

export interface SidebarProps {
  sessions: SessionSummary[];
  activeId: string | null;
  running: boolean;
  llmConfigured: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onOpenProviders: () => void;
}

export function Sidebar({
  sessions,
  activeId,
  running,
  llmConfigured,
  onSelect,
  onNew,
  onDelete,
  onOpenProviders,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  // Keeps the "2m ago" column honest as time passes.
  useRelativeTick();
  const filtered = sessions.filter((session) =>
    session.title.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <aside
      aria-label="Sessions"
      className="border-line bg-surface flex h-full w-full flex-col border-r"
    >
      <div className="flex items-center gap-2.5 px-4 pt-4 pb-3">
        <div className="bg-lime flex h-7 w-7 items-center justify-center rounded-md text-[11px] font-bold text-[#0b0e05]">
          F
        </div>
        <div className="min-w-0">
          <p className="text-fg font-mono text-sm font-semibold tracking-[0.2em]">FORGE</p>
          <p className="text-muted-2 font-mono text-[9px] tracking-[0.18em] uppercase">
            coding harness
          </p>
        </div>
        <span
          className={cx(
            'ml-auto h-1.5 w-1.5 rounded-full',
            llmConfigured ? 'bg-mint' : 'bg-danger',
          )}
          title={llmConfigured ? 'Model credentials detected' : 'Model credentials missing'}
        />
      </div>

      <div className="px-3">
        <Button
          variant="primary"
          className="w-full justify-between"
          onClick={onNew}
          disabled={running}
          title={running ? 'Stop the current run before starting a new session' : undefined}
        >
          <span className="flex items-center gap-2">
            <Plus className="h-4 w-4" /> New session
          </span>
          {/* Decorative shortcut hint: excluded from the accessible name so
              the button is named exactly by its visible text. */}
          <kbd
            aria-hidden
            className="rounded bg-black/20 px-1.5 py-0.5 font-mono text-[9px] text-[#0b0e05]/70"
          >
            ⌘K
          </kbd>
        </Button>
      </div>

      <div className="px-3 pt-3">
        <label className="border-line flex h-8 items-center gap-2 rounded-lg border bg-[#0b0f14] px-2.5">
          <Search className="text-muted-2 h-3.5 w-3.5" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search sessions"
            aria-label="Search sessions"
            className="text-fg placeholder:text-muted-2 w-full bg-transparent text-xs focus:outline-none"
          />
        </label>
      </div>

      <div className="mt-3 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {filtered.length === 0 ? (
          <p className="text-muted-2 px-3 py-6 text-center text-[11px]">
            {sessions.length === 0 ? 'No sessions yet.' : 'No matching sessions.'}
          </p>
        ) : (
          <ul className="space-y-0.5">
            {filtered.map((session) => {
              const active = session.id === activeId;
              return (
                <li key={session.id} className="group relative">
                  <button
                    type="button"
                    onClick={() => onSelect(session.id)}
                    disabled={running && !active}
                    className={cx(
                      'w-full rounded-lg px-2.5 py-2 pr-7 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                      active
                        ? 'border-lime/25 bg-lime/[0.07] border'
                        : 'hover:bg-surface-3 border border-transparent',
                    )}
                  >
                    <p className="truncate text-xs font-medium text-[#dbe4ec]">{session.title}</p>
                    <p className="text-muted-2 mt-1 flex items-center gap-1.5 font-mono text-[9.5px]">
                      <Circle
                        className={cx(
                          'h-1.5 w-1.5',
                          session.status === 'running'
                            ? 'fill-blue text-blue'
                            : session.status === 'error'
                              ? 'fill-danger text-danger'
                              : 'fill-muted-2 text-muted-2',
                        )}
                      />
                      <span className="truncate">{session.model}</span>
                      <span>·</span>
                      <span>{relativeTime(session.updatedAt)}</span>
                      <span>·</span>
                      <span>{session.messageCount} msg</span>
                    </p>
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${session.title}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (window.confirm(`Delete session "${session.title}" and its workspace?`)) {
                        onDelete(session.id);
                      }
                    }}
                    disabled={running}
                    className="text-muted-2 hover:bg-danger/10 hover:text-danger focus-visible:text-danger absolute top-1/2 right-1.5 flex -translate-y-1/2 rounded p-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 disabled:opacity-40 max-lg:opacity-100"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="border-line border-t px-4 py-3">
        <button
          type="button"
          onClick={onOpenProviders}
          className="border-line bg-surface-2 hover:border-lime/40 hover:text-lime mb-2.5 flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11px] text-[#cfdae4] transition-colors"
          title="Manage model providers, API keys and OAuth"
        >
          <span className="flex items-center gap-1.5">
            <Settings2 className="h-3 w-3" /> Providers
          </span>
          <span className="text-muted-2 font-mono text-[9px]">BYOK / OAuth</span>
        </button>
        <div className="text-muted-2 flex items-center justify-between font-mono text-[9px] tracking-widest uppercase">
          <span>local runtime</span>
          <span className="flex items-center gap-1.5">
            <span
              className={cx('h-1.5 w-1.5 rounded-full', llmConfigured ? 'bg-mint' : 'bg-danger')}
            />
            {llmConfigured ? 'model ready' : 'no model'}
          </span>
        </div>
        <p className="text-muted-2 mt-1 truncate font-mono text-[9px]">
          sqlite · sandboxed tools · sse
        </p>
      </div>
    </aside>
  );
}
