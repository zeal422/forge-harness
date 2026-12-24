'use client';

import { useEffect, useRef, useState } from 'react';
import { Folder, X } from 'lucide-react';
import { apiFetch } from '@/lib/client/api';
import type { ProjectRecord } from '@/lib/types';
import { cx } from '@/lib/utils';
import { Badge, Button } from '../ui';
import { FolderBrowser } from './folder-browser';

const inputClass =
  'border-line-strong text-fg focus:border-lime/50 h-8 w-full rounded-md border bg-[#0a0e13] px-2.5 text-xs focus:outline-none';

/**
 * New-session project chooser, opened on every New session when project
 * folders are enabled (including with zero registered projects). Picking a
 * project creates the session in its folder; the scratch option keeps the
 * managed-workspace behavior from before. Adding a folder registers the
 * project first, then starts the session inside it. An optional
 * preferredProjectId preselects from the sidebar filter (a project id, or
 * null for scratch); without it the last used project, then the first
 * active project, then scratch is selected.
 */
export function ProjectPicker({
  projects,
  preferredProjectId,
  lastProjectId,
  projectsEnabled,
  onConfirm,
  onCancel,
}: {
  projects: ProjectRecord[];
  /** Sidebar-filter preselection: a project id, null for scratch, or undefined for the last-used default. */
  preferredProjectId?: string | null;
  lastProjectId: string | null;
  projectsEnabled: boolean;
  onConfirm: (projectId: string | null, created?: ProjectRecord) => void;
  onCancel: () => void;
}) {
  const active = projects.filter((project) => !project.archived);
  const initial =
    active.find((project) => project.id === lastProjectId)?.id ?? active[0]?.id ?? null;
  const hasPreferred = preferredProjectId !== undefined;
  const [selected, setSelected] = useState<string | null>(
    hasPreferred ? preferredProjectId : initial,
  );
  // A filter preselection counts as explicit for the late-restore rule:
  // only an untouched All-projects picker accepts a restored last project.
  const [userPicked, setUserPicked] = useState(hasPreferred);
  const [prevLastProjectId, setPrevLastProjectId] = useState<string | null>(lastProjectId);
  // A late-restored lastProjectId applies only while the user has not picked
  // anything yet; an explicit project or scratch choice always wins.
  if (lastProjectId !== prevLastProjectId) {
    setPrevLastProjectId(lastProjectId);
    if (!userPicked && lastProjectId) {
      const restored = active.find((project) => project.id === lastProjectId);
      if (restored) setSelected(restored.id);
    }
  }
  // The picker can open before the boot project list lands (it mounts with
  // zero projects and scratch selected). When the list arrives, an
  // untouched picker without a filter preselection re-derives its selection
  // in the usual order; an explicit pick or preselection always wins.
  const activeKey = active.map((project) => project.id).join('\u0000');
  const [prevActiveKey, setPrevActiveKey] = useState(activeKey);
  if (activeKey !== prevActiveKey) {
    setPrevActiveKey(activeKey);
    if (!hasPreferred && !userPicked) {
      setSelected(
        active.find((project) => project.id === lastProjectId)?.id ?? active[0]?.id ?? null,
      );
    }
  }
  const pickProject = (id: string | null) => {
    setUserPicked(true);
    setSelected(id);
  };
  const [showBrowser, setShowBrowser] = useState(false);
  const [browserInitialPath, setBrowserInitialPath] = useState<string | undefined>(undefined);
  const [nameDraft, setNameDraft] = useState('');
  const [pathDraft, setPathDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const onCancelRef = useRef(onCancel);
  const confirmGenerationRef = useRef(0);
  useEffect(() => {
    onCancelRef.current = onCancel;
  }, [onCancel]);
  const cancelPicker = () => {
    // Invalidate any in-flight create confirmation first: registration may
    // finish on the server, but a cancelled picker must not start a session.
    confirmGenerationRef.current += 1;
    onCancelRef.current();
  };
  const cancelPickerRef = useRef(cancelPicker);
  useEffect(() => {
    cancelPickerRef.current = cancelPicker;
  });
  useEffect(() => {
    return () => {
      confirmGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelPickerRef.current();
        return;
      }
      if (event.key === 'Tab' && panelRef.current) {
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (
          event.shiftKey &&
          (document.activeElement === first || document.activeElement === panelRef.current)
        ) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const createAndConfirm = async (folderPath: string) => {
    const myGeneration = ++confirmGenerationRef.current;
    setCreating(true);
    setError(null);
    try {
      const result = await apiFetch<{ project: ProjectRecord }>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          path: folderPath,
          ...(nameDraft.trim() ? { name: nameDraft.trim() } : {}),
        }),
      });
      if (confirmGenerationRef.current !== myGeneration) return;
      onConfirm(result.project.id, result.project);
    } catch (caught) {
      if (confirmGenerationRef.current !== myGeneration) return;
      setError(caught instanceof Error ? caught.message : 'Failed to add the project.');
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Cancel new session"
        className="absolute inset-0 bg-black/70"
        onClick={cancelPicker}
      />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Choose a project for the new session"
        className="border-line-strong bg-surface relative flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border shadow-2xl outline-none"
      >
        <div className="border-line flex items-center gap-2 border-b px-4 py-3">
          <Folder className="text-lime h-4 w-4" />
          <p className="text-fg flex-1 text-sm font-semibold">New session: choose a project</p>
          <Button
            size="icon"
            variant="ghost"
            onClick={cancelPicker}
            title="Close"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {error ? (
            <p
              role="alert"
              className="border-danger/30 bg-danger/[0.08] text-danger mb-3 rounded-lg border px-3 py-2 text-xs"
            >
              {error}
            </p>
          ) : null}
          <div role="radiogroup" aria-label="Projects" className="space-y-1.5">
            {active.map((project) => {
              const isLast = project.id === lastProjectId;
              const isSelected = selected === project.id;
              return (
                <button
                  key={project.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  onClick={() => pickProject(project.id)}
                  className={cx(
                    'w-full rounded-lg border px-3 py-2 text-left transition-colors',
                    isSelected
                      ? 'border-lime/30 bg-lime/[0.07]'
                      : 'border-line bg-surface-2 hover:bg-surface-3',
                  )}
                >
                  <span className="flex items-center gap-2">
                    <span className="text-fg text-xs font-medium">{project.name}</span>
                    {isLast ? <Badge variant="accent">last used</Badge> : null}
                    {project.pinned ? <Badge variant="info">pinned</Badge> : null}
                  </span>
                  <span className="text-muted-2 mt-0.5 block truncate font-mono text-[10px]">
                    {project.path}
                  </span>
                </button>
              );
            })}
            <button
              type="button"
              role="radio"
              aria-checked={selected === null}
              onClick={() => pickProject(null)}
              className={cx(
                'w-full rounded-lg border px-3 py-2 text-left transition-colors',
                selected === null
                  ? 'border-lime/30 bg-lime/[0.07]'
                  : 'border-line bg-surface-2 hover:bg-surface-3',
              )}
            >
              <span className="text-fg text-xs font-medium">No project (scratch)</span>
              <span className="text-muted-2 mt-0.5 block text-[10px]">
                A managed workspace under the Forge workspaces root, as before.
              </span>
            </button>
          </div>

          {projectsEnabled ? (
            <div className="border-line bg-surface-2 mt-3 rounded-xl border p-3">
              <p className="text-fg text-xs font-medium">Add or choose a project folder</p>
              <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_2fr]">
                <input
                  value={nameDraft}
                  onChange={(event) => setNameDraft(event.target.value)}
                  placeholder="Name (optional)"
                  aria-label="New project name"
                  className={inputClass}
                />
                <input
                  value={pathDraft}
                  onChange={(event) => setPathDraft(event.target.value)}
                  placeholder="/home/you/projects/my-app"
                  aria-label="New project folder path"
                  className={cx(inputClass, 'font-mono')}
                />
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  loading={creating}
                  disabled={!pathDraft.trim()}
                  onClick={() => void createAndConfirm(pathDraft)}
                >
                  Add folder and start
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if (!showBrowser) setBrowserInitialPath(pathDraft.trim() || undefined);
                    setShowBrowser((v) => !v);
                  }}
                >
                  Browse folders…
                </Button>
              </div>
              {showBrowser ? (
                <div className="mt-3">
                  <FolderBrowser
                    initialPath={browserInitialPath}
                    selectLabel="Add this folder"
                    onSelect={(folderPath) => {
                      setShowBrowser(false);
                      void createAndConfirm(folderPath);
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-muted-2 mt-3 text-[11px] leading-relaxed">
              Project folders are unavailable on this deployment; new sessions use scratch
              workspaces.
            </p>
          )}
        </div>
        <div className="border-line flex items-center justify-end gap-2 border-t px-4 py-3">
          <Button variant="ghost" size="sm" onClick={cancelPicker}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            loading={creating}
            onClick={() => onConfirm(selected)}
          >
            Start session
          </Button>
        </div>
      </div>
    </div>
  );
}
