'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, FolderPlus, Pin, Trash2 } from 'lucide-react';
import { apiFetch } from '@/lib/client/api';
import type { ProjectRecord } from '@/lib/types';
import { cx } from '@/lib/utils';
import { Badge, Button, Spinner } from '../ui';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { FolderBrowser } from './folder-browser';

const inputClass =
  'border-line-strong text-fg focus:border-lime/50 h-8 w-full rounded-md border bg-[#0a0e13] px-2.5 text-xs focus:outline-none';

export function SettingsProjects({
  projectsEnabled,
  onChanged,
  projectRemoval,
}: {
  projectsEnabled: boolean;
  /** Fired after any create, update, or unregister so the shell can refresh. */
  onChanged: () => void;
  projectRemoval: {
    removeProject: (project: ProjectRecord, mode: 'unregister' | 'purge') => Promise<string[]>;
    removingIds: readonly string[];
  };
}) {
  const [projects, setProjects] = useState<ProjectRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [pathDraft, setPathDraft] = useState('');
  const [showBrowser, setShowBrowser] = useState(false);
  const [browserInitialPath, setBrowserInitialPath] = useState<string | undefined>(undefined);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [folderFor, setFolderFor] = useState<string | null>(null);
  const [renameDrafts, setRenameDrafts] = useState<Record<string, string>>({});
  const [pendingUnregister, setPendingUnregister] = useState<ProjectRecord | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);

  // Monotonic refresh sequence: a stale GET that resolves after a newer
  // mutation refresh must not overwrite the fresher list or error.
  const refreshSeqRef = useRef(0);
  const refresh = useCallback(async () => {
    const mySeq = ++refreshSeqRef.current;
    try {
      const result = await apiFetch<{ projects: ProjectRecord[] }>('/api/projects?archived=1');
      if (refreshSeqRef.current !== mySeq) return;
      setProjects(result.projects);
      setError(null);
    } catch (caught) {
      if (refreshSeqRef.current !== mySeq) return;
      setError(caught instanceof Error ? caught.message : 'Failed to load projects.');
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await refresh();
    })();
  }, [refresh]);

  const act = async (id: string, run: () => Promise<unknown>, done: string) => {
    setPendingIds((previous) => new Set(previous).add(id));
    setError(null);
    setNote(null);
    try {
      await run();
      setNote(done);
      await refresh();
      onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Project update failed.');
    } finally {
      // Clear only this project's pending entry so overlapping operations
      // on other projects keep their own loading state.
      setPendingIds((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  };

  const patch = (id: string, body: Record<string, unknown>, done: string) =>
    act(
      id,
      () =>
        apiFetch(`/api/projects/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        }),
      done,
    );

  const createFromPath = async (folderPath: string) => {
    const submittedName = nameDraft;
    setCreating(true);
    setError(null);
    setNote(null);
    try {
      const result = await apiFetch<{ project: ProjectRecord }>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          path: folderPath,
          ...(nameDraft.trim() ? { name: nameDraft.trim() } : {}),
        }),
      });
      setNote(`Project "${result.project.name}" added.`);
      // Clear only drafts still holding the submitted values; edits made
      // while the create was in flight must survive.
      setNameDraft((previous) => (previous === submittedName ? '' : previous));
      setPathDraft((previous) => (previous === folderPath ? '' : previous));
      setShowBrowser(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to add the project.');
      return;
    } finally {
      setCreating(false);
    }
    await refresh();
    onChanged();
  };

  return (
    <div>
      {error ? (
        <p
          role="alert"
          className="border-danger/30 bg-danger/[0.08] text-danger mb-3 rounded-lg border px-3 py-2 text-xs"
        >
          {error}
        </p>
      ) : null}
      {note ? (
        <p
          role="status"
          className="border-mint/25 bg-mint/[0.08] text-mint mb-3 rounded-lg border px-3 py-2 text-xs"
        >
          {note}
        </p>
      ) : null}

      {!projectsEnabled ? (
        <p className="border-warn/30 bg-warn/[0.08] text-warn rounded-lg border px-3 py-2 text-xs leading-relaxed">
          Project folders live on the host filesystem, so they are unavailable on Vercel
          deployments. Sessions here use scratch workspaces that reset with the instance.
        </p>
      ) : (
        <div
          ref={anchorRef}
          tabIndex={-1}
          id="settings-add-project"
          className="border-line bg-surface-2 rounded-xl border p-3"
        >
          <p className="text-fg flex items-center gap-1.5 text-xs font-medium">
            <FolderPlus className="h-3.5 w-3.5" /> Add a project folder
          </p>
          <p className="text-muted-2 mt-1 text-[11px] leading-relaxed">
            Sessions in a project work directly in that folder. Forge never deletes, moves, or
            renames project files; unregistering a project only removes its registry entry.
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_2fr]">
            <label className="block">
              <span className="text-muted mb-1 block text-[10px]">Project name (optional)</span>
              <input
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                placeholder="Folder name by default"
                aria-label="New project name"
                className={inputClass}
              />
            </label>
            <label className="block">
              <span className="text-muted mb-1 block text-[10px]">Absolute folder path</span>
              <input
                value={pathDraft}
                onChange={(event) => setPathDraft(event.target.value)}
                placeholder="/home/you/projects/my-app"
                aria-label="New project folder path"
                className={cx(inputClass, 'font-mono')}
              />
            </label>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={!pathDraft.trim() || creating}
              loading={creating}
              onClick={() => void createFromPath(pathDraft)}
            >
              Add project
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (!showBrowser) setBrowserInitialPath(pathDraft.trim() || undefined);
                setShowBrowser((value) => !value);
              }}
            >
              Browse folders…
            </Button>
          </div>
          {showBrowser ? (
            <div className="mt-3">
              <FolderBrowser
                initialPath={browserInitialPath}
                onSelect={(folderPath) => {
                  setPathDraft(folderPath);
                  setShowBrowser(false);
                }}
              />
            </div>
          ) : null}
        </div>
      )}

      <div className="mt-4">
        <p className="text-muted-2 mb-2 font-mono text-[9px] tracking-widest uppercase">
          registered projects
        </p>
        {!projects ? (
          error ? (
            <div className="p-4">
              <Button size="sm" variant="outline" onClick={() => void refresh()}>
                Retry
              </Button>
            </div>
          ) : (
            <div className="text-muted flex items-center gap-2 p-4 text-xs">
              <Spinner /> Loading projects…
            </div>
          )
        ) : projects.length === 0 ? (
          <p className="border-line bg-surface-2 text-muted rounded-xl border px-4 py-6 text-center text-xs leading-relaxed">
            No projects yet. Add a folder above, or start a session from New session and choose
            scratch until you are ready.
          </p>
        ) : (
          <ul className="space-y-2">
            {projects.map((project) => (
              <li
                key={project.id}
                id={`settings-project-${project.id}`}
                data-settings-project-card=""
                className="border-line bg-surface-2 rounded-xl border p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={renameDrafts[project.id] ?? project.name}
                    onChange={(event) =>
                      setRenameDrafts((previous) => ({
                        ...previous,
                        [project.id]: event.target.value,
                      }))
                    }
                    aria-label={`Name for ${project.name}`}
                    className="border-line-strong text-fg focus:border-lime/50 h-7 min-w-0 flex-1 rounded-md border bg-[#0a0e13] px-2 text-xs focus:outline-none sm:max-w-56"
                  />
                  <Badge variant={project.archived ? 'neutral' : 'accent'}>
                    {project.archived ? 'archived' : 'active'}
                  </Badge>
                  {project.pinned ? <Badge variant="info">pinned</Badge> : null}
                  <span className="text-muted-2 font-mono text-[10px]">
                    {project.sessionCount} session{project.sessionCount === 1 ? '' : 's'}
                  </span>
                </div>
                <p
                  className="text-muted-2 mt-1.5 truncate font-mono text-[10px]"
                  title={project.path}
                >
                  {project.path}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    loading={pendingIds.has(project.id)}
                    disabled={(renameDrafts[project.id] ?? project.name) === project.name}
                    onClick={() =>
                      void patch(
                        project.id,
                        { name: (renameDrafts[project.id] ?? project.name).trim() },
                        `Renamed to "${(renameDrafts[project.id] ?? project.name).trim()}".`,
                      )
                    }
                  >
                    Rename
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={pendingIds.has(project.id)}
                    onClick={() =>
                      void patch(
                        project.id,
                        { pinned: !project.pinned },
                        project.pinned ? 'Unpinned.' : 'Pinned.',
                      )
                    }
                  >
                    <Pin className="h-3 w-3" /> {project.pinned ? 'Unpin' : 'Pin'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={pendingIds.has(project.id)}
                    onClick={() =>
                      void patch(
                        project.id,
                        { archived: !project.archived },
                        project.archived ? 'Project unarchived.' : 'Project archived.',
                      )
                    }
                  >
                    <Archive className="h-3 w-3" /> {project.archived ? 'Unarchive' : 'Archive'}
                  </Button>
                  {projectsEnabled ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setFolderFor(folderFor === project.id ? null : project.id)}
                    >
                      Change folder…
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="danger"
                    loading={
                      pendingIds.has(project.id) || projectRemoval.removingIds.includes(project.id)
                    }
                    onClick={() => setPendingUnregister(project)}
                  >
                    <Trash2 className="h-3 w-3" /> Unregister
                  </Button>
                </div>
                {folderFor === project.id ? (
                  <div className="mt-3">
                    <FolderBrowser
                      initialPath={project.path}
                      selectLabel="Move project here"
                      onSelect={(folderPath) => {
                        setFolderFor(null);
                        void patch(
                          project.id,
                          { path: folderPath },
                          'Project folder changed; sessions follow it.',
                        );
                      }}
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
      <ConfirmDialog
        open={pendingUnregister !== null}
        title={pendingUnregister ? `Unregister "${pendingUnregister.name}"?` : ''}
        description="The project will be removed from Forge. Its folder and files stay on disk, and its sessions keep working in that folder, detached from the project. Re-adding the folder later creates a new project."
        confirmLabel="Unregister project"
        destructive
        onConfirm={() => {
          const project = pendingUnregister;
          setPendingUnregister(null);
          if (!project) return;
          // Defer past the dialog's focus restore: act disables the
          // originating button synchronously, which would swallow it.
          requestAnimationFrame(() => {
            void act(
              project.id,
              () => projectRemoval.removeProject(project, 'unregister'),
              'Project unregistered. Its folder was not touched.',
            ).then(() => {
              // The unmounted row held focus; land on the section anchor.
              if (document.activeElement === document.body) anchorRef.current?.focus();
            });
          });
        }}
        onCancel={() => setPendingUnregister(null)}
      />
    </div>
  );
}
