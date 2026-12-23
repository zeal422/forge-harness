'use client';

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Circle, Plus, Search, Settings, Trash2 } from 'lucide-react';
import type { ProjectRecord, SessionSummary } from '@/lib/types';
import { cx, relativeTime } from '@/lib/utils';
import { useRelativeTick } from '@/lib/client/hooks';
import {
  deleteSessionConfirmMessage,
  isSessionWorkspaceProtected,
} from '@/lib/client/workspace-delete';
import { Button } from './ui';

export const ALL_PROJECTS_FILTER = 'all';
export const SCRATCH_FILTER = 'scratch';

export interface SidebarProps {
  sessions: SessionSummary[];
  projects: ProjectRecord[];
  projectFilter: string;
  onProjectFilterChange: (value: string) => void;
  activeId: string | null;
  running: boolean;
  llmConfigured: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onOpenSettings: (trigger: HTMLElement) => void;
  workspaceRoot: string;
}

function SessionRow({
  session,
  active,
  running,
  onSelect,
  onDelete,
  workspaceProtected,
}: {
  session: SessionSummary;
  active: boolean;
  running: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  workspaceProtected: boolean;
}) {
  return (
    <li className="group relative">
      <button
        type="button"
        onClick={() => onSelect(session.id)}
        className={cx(
          'w-full rounded-lg px-2.5 py-2 pr-7 text-left transition-colors',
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
          if (window.confirm(deleteSessionConfirmMessage(session.title, workspaceProtected))) {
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
}

export function Sidebar({
  sessions,
  projects,
  projectFilter,
  onProjectFilterChange,
  activeId,
  running,
  llmConfigured,
  onSelect,
  onNew,
  onDelete,
  onOpenSettings,
  workspaceRoot,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // Keeps the "2m ago" column honest as time passes.
  useRelativeTick();

  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sessions.filter((session) => {
      if (projectFilter === SCRATCH_FILTER) {
        if (session.projectId) return false;
      } else if (projectFilter !== ALL_PROJECTS_FILTER) {
        if (session.projectId !== projectFilter) return false;
      }
      if (!needle) return true;
      const projectName = session.projectId ? (projectById.get(session.projectId)?.name ?? '') : '';
      return (
        session.title.toLowerCase().includes(needle) ||
        session.model.toLowerCase().includes(needle) ||
        projectName.toLowerCase().includes(needle)
      );
    });
  }, [sessions, query, projectFilter, projectById]);

  const groups = useMemo(() => {
    const byKey = new Map<string, { key: string; label: string; sessions: SessionSummary[] }>();
    for (const session of filtered) {
      const key = session.projectId ?? SCRATCH_FILTER;
      const label =
        (session.projectId ? projectById.get(session.projectId)?.name : undefined) ??
        'Scratch / no project';
      const group = byKey.get(key) ?? { key, label, sessions: [] };
      group.sessions.push(session);
      byKey.set(key, group);
    }
    const ordered = [...byKey.values()];
    const projectRank = (key: string) => {
      if (key === SCRATCH_FILTER) return Number.MAX_SAFE_INTEGER;
      const index = projects.findIndex((project) => project.id === key);
      return index === -1 ? Number.MAX_SAFE_INTEGER - 1 : index;
    };
    return ordered.sort((a, b) => projectRank(a.key) - projectRank(b.key));
  }, [filtered, projectById, projects]);

  const searching = query.trim() !== '';
  const toggleGroup = (key: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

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
        <Button variant="primary" className="w-full justify-between" onClick={onNew}>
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
        <label className="border-line focus-within:border-lime/60 focus-within:ring-lime/40 flex h-8 items-center gap-2 rounded-lg border bg-[#0b0f14] px-2.5 focus-within:ring-2">
          <Search className="text-muted-2 h-3.5 w-3.5" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search sessions"
            aria-label="Search sessions"
            className="text-fg placeholder:text-muted-2 w-full bg-transparent text-xs focus:outline-none"
          />
        </label>
        <label className="sr-only" htmlFor="sidebar-project-filter">
          Filter by project
        </label>
        <select
          id="sidebar-project-filter"
          aria-label="Filter by project"
          value={projectFilter}
          onChange={(event) => onProjectFilterChange(event.target.value)}
          className="border-line text-muted focus-visible:ring-lime/60 focus:border-lime/50 mt-2 h-8 w-full rounded-lg border bg-[#0b0f14] px-2 font-mono text-[10px] focus-visible:ring-2 focus-visible:outline-none"
        >
          <option value={ALL_PROJECTS_FILTER}>All projects</option>
          <option value={SCRATCH_FILTER}>Scratch / no project</option>
          {projects
            .filter((project) => !project.archived)
            .map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
        </select>
      </div>

      <div className="mt-3 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {filtered.length === 0 ? (
          <p className="text-muted-2 px-3 py-6 text-center text-[11px]">
            {sessions.length === 0 ? 'No sessions yet.' : 'No matching sessions.'}
          </p>
        ) : (
          <div className="space-y-3">
            {groups.map((group) => {
              const isCollapsed = !searching && collapsed.has(group.key);
              return (
                <section key={group.key} aria-label={group.label}>
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleGroup(group.key)}
                    className="text-muted-2 hover:text-fg flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left font-mono text-[9.5px] tracking-widest uppercase"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="h-3 w-3" />
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{group.label}</span>
                    <span>{group.sessions.length}</span>
                  </button>
                  {isCollapsed ? null : (
                    <ul className="mt-1 space-y-0.5">
                      {group.sessions.map((session) => (
                        <SessionRow
                          key={session.id}
                          session={session}
                          active={session.id === activeId}
                          running={running}
                          onSelect={onSelect}
                          onDelete={onDelete}
                          workspaceProtected={isSessionWorkspaceProtected(
                            session,
                            sessions,
                            projects,
                            workspaceRoot,
                          )}
                        />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <div className="border-line border-t px-4 py-3">
        <button
          type="button"
          onClick={(event) => onOpenSettings(event.currentTarget)}
          className="border-line bg-surface-2 hover:border-lime/40 hover:text-lime mb-2.5 flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11px] text-[#cfdae4] transition-colors"
          title="Open Settings: providers, models, projects, and runtime"
        >
          <span className="flex items-center gap-1.5">
            <Settings className="h-3 w-3" /> Settings
          </span>
          <span className="text-muted-2 font-mono text-[9px]">providers · models · projects</span>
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
