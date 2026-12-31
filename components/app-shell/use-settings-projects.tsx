'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import { createRefreshSequence, refreshReconciledSessions } from '@/lib/client/settings-refresh';
import {
  ALL_PROJECTS_FILTER,
  SCRATCH_FILTER,
  lazyCreateProjectId,
  projectFieldsChanged,
  reconcileProjectFilter,
  shouldRestoreLastProject,
} from '@/lib/client/settings-projects-state';
import type { RunUiState } from '@/lib/client/run-events';
import type { AppConfig } from '@/lib/client/types';
import type { ProjectRecord, SessionDetail, SessionSummary } from '@/lib/types';
import { ProjectPicker } from '../settings/project-picker';
import {
  SettingsWindow,
  isSettingsSection,
  type SettingsSectionId,
} from '../settings/settings-window';

const LAST_PROJECT_KEY = 'forge-last-project-id';
export { ALL_PROJECTS_FILTER, SCRATCH_FILTER };

function initialSection(): SettingsSectionId | null {
  if (typeof window === 'undefined') return null;
  const value = new URLSearchParams(window.location.search).get('settings');
  return isSettingsSection(value) ? value : null;
}

function initialLastProjectId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

function replaceSettingsParam(section: SettingsSectionId | null): void {
  try {
    const params = new URLSearchParams(window.location.search);
    if (section) params.set('settings', section);
    else params.delete('settings');
    const query = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
    );
  } catch {
    // History updates are a convenience; the window works without them.
  }
}

/**
 * Settings window and project state for the shell: project loading, the
 * sidebar project filter, last-used project memory (local + server
 * settings), the ?settings= URL param, and the new-session picker decision.
 * Renders the overlay nodes so AppShell stays within its line budget.
 */
export function useSettingsProjects({
  config,
  session,
  sessionLoadError,
  handleNewSession,
  refreshConfig,
  setSessions,
  setSession,
  reconcileServerSessions,
  snapshotModeVersions,
  snapshotSessionIds,
  deletedIdsRef,
  setUi,
  activeSessionRef,
  onSessionsRemoved,
  sessionDeleteDialog,
}: {
  config: AppConfig | null;
  session: SessionDetail | null;
  sessionLoadError: string | null;
  handleNewSession: (projectId?: string | null) => Promise<void>;
  refreshConfig: () => Promise<unknown>;
  setSessions: (updater: (previous: SessionSummary[]) => SessionSummary[]) => void;
  setSession: (updater: (previous: SessionDetail | null) => SessionDetail | null) => void;
  reconcileServerSessions: (
    sessions: SessionSummary[],
    capturedVersions: ReadonlyMap<string, number>,
    options?: { initialIds?: ReadonlySet<string> },
  ) => SessionSummary[];
  snapshotModeVersions: () => Map<string, number>;
  snapshotSessionIds: () => Set<string>;
  deletedIdsRef: MutableRefObject<Set<string>>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  activeSessionRef: MutableRefObject<string | null>;
  onSessionsRemoved: (ids: Iterable<string>) => Promise<void>;
  sessionDeleteDialog: ReactNode;
}) {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [projectFilter, setProjectFilterState] = useState<string>(ALL_PROJECTS_FILTER);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId | null>(initialSection);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [lastProjectId, setLastProjectId] = useState<string | null>(initialLastProjectId);
  const settingsTriggerRef = useRef<HTMLElement | null>(null);
  const lastProjectChoiceRef = useRef(0);
  const sessionDetailRef = useRef<SessionDetail | null>(session);
  useEffect(() => {
    sessionDetailRef.current = session;
  }, [session]);
  const projectsRef = useRef(projects);
  const projectFilterRef = useRef(projectFilter);
  const lastProjectIdRef = useRef(lastProjectId);
  // Passive-effect mirrors as a backstop; the setters below also update
  // these refs synchronously so the lazy-create resolver, which reads them
  // at submission time, never sees values from the previous render after a
  // selection, refresh, or restoration commits.
  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);
  useEffect(() => {
    projectFilterRef.current = projectFilter;
  }, [projectFilter]);
  useEffect(() => {
    lastProjectIdRef.current = lastProjectId;
  }, [lastProjectId]);
  // First-message lazy creates read the latest selection through refs, so a
  // stale render closure can never create the session in the wrong folder.
  const resolveLazyCreateProjectId = useCallback(
    () =>
      lazyCreateProjectId({
        projects: projectsRef.current,
        filter: projectFilterRef.current,
        lastProjectId: lastProjectIdRef.current,
      }),
    [],
  );
  const refreshSessionsSequenceRef = useRef(createRefreshSequence());

  const refreshProjectsSeqRef = useRef(0);
  const refreshProjects = useCallback(async () => {
    const mySeq = ++refreshProjectsSeqRef.current;
    try {
      const result = await apiFetch<{ projects: ProjectRecord[] }>('/api/projects?archived=1');
      if (refreshProjectsSeqRef.current !== mySeq) return;
      projectsRef.current = result.projects;
      setProjects(result.projects);
      // A selected project that was archived or unregistered falls back to
      // All projects so its sessions stay visible and New session picks right.
      const reconciledFilter = reconcileProjectFilter(projectFilterRef.current, result.projects);
      projectFilterRef.current = reconciledFilter;
      setProjectFilterState(reconciledFilter);
    } catch {
      // Project chrome is best-effort at boot; Settings > Projects shows
      // the load error with a Retry action and refreshes.
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await refreshProjects();
    })();
  }, [refreshProjects]);

  // With no local last-used value (fresh browser or cleared storage), restore
  // the server-persisted lastProjectId unless the user has chosen one first.
  useEffect(() => {
    if (initialLastProjectId() !== null) return;
    const choiceAtStart = lastProjectChoiceRef.current;
    let cancelled = false;
    void (async () => {
      try {
        const result = await apiFetch<{ settings: { lastProjectId: string | null } }>(
          '/api/settings',
        );
        if (cancelled) return;
        // Storage may be unavailable, so the in-memory choice revision is
        // the guard: a late response must not overwrite a pending-era pick.
        if (
          result.settings.lastProjectId &&
          shouldRestoreLastProject({
            choiceAtStart,
            choiceNow: lastProjectChoiceRef.current,
            localValue: initialLastProjectId(),
          })
        ) {
          lastProjectIdRef.current = result.settings.lastProjectId;
          setLastProjectId(result.settings.lastProjectId);
        }
      } catch {
        // Best-effort: missing server memory leaves the picker default.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Project mutations change session projectId/workspacePath server-side.
  // Reconcile the summary list through the mode-aware path and patch only
  // the active detail's project fields, so drafts, runs, and mode versions
  // are never clobbered by a refresh.
  const bumpWorkspaceVersion = useCallback(() => {
    setUi((previous) => ({ ...previous, workspaceVersion: previous.workspaceVersion + 1 }));
  }, [setUi]);

  const refreshSessions = useCallback(async () => {
    const mySequence = refreshSessionsSequenceRef.current.next();
    try {
      const reconciled = await refreshReconciledSessions({
        snapshotModeVersions,
        snapshotSessionIds,
        fetchSessions: () => apiFetch<{ sessions: SessionSummary[] }>('/api/sessions'),
        reconcileServerSessions,
        getDeletedIds: () => deletedIdsRef.current,
        isCurrent: () => refreshSessionsSequenceRef.current.isCurrent(mySequence),
      });
      if (!refreshSessionsSequenceRef.current.isCurrent(mySequence)) return;
      setSessions(() => reconciled);
      const activeId = activeSessionRef.current;
      if (activeId) {
        const summary = reconciled.find((item) => item.id === activeId);
        if (summary) {
          const pathChanged = projectFieldsChanged(sessionDetailRef.current, summary);
          setSession((previous) =>
            previous && previous.id === activeId
              ? {
                  ...previous,
                  projectId: summary.projectId ?? null,
                  workspacePath: summary.workspacePath ?? null,
                }
              : previous,
          );
          if (pathChanged) bumpWorkspaceVersion();
        }
      }
    } catch {
      // Best-effort chrome refresh; the next load reconciles from the server.
    }
  }, [
    activeSessionRef,
    bumpWorkspaceVersion,
    deletedIdsRef,
    reconcileServerSessions,
    setSession,
    setSessions,
    snapshotModeVersions,
    snapshotSessionIds,
  ]);

  const handleProjectsChanged = useCallback(() => {
    void refreshProjects();
    bumpWorkspaceVersion();
    void refreshSessions();
  }, [bumpWorkspaceVersion, refreshProjects, refreshSessions]);

  const recordLastProject = useCallback((projectId: string | null) => {
    lastProjectChoiceRef.current += 1;
    lastProjectIdRef.current = projectId;
    setLastProjectId(projectId);
    try {
      if (projectId) window.localStorage.setItem(LAST_PROJECT_KEY, projectId);
      else window.localStorage.removeItem(LAST_PROJECT_KEY);
    } catch {
      // Storage can be unavailable; the server setting below still applies.
    }
    if (projectId) {
      void apiFetch('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ lastProjectId: projectId }),
      }).catch(() => undefined);
    }
  }, []);

  const [removingIds, setRemovingIds] = useState<readonly string[]>([]);

  // Shared removal: unregister detaches sessions; purge deletes their records.
  const removeProject = useCallback(
    async (project: ProjectRecord, mode: 'unregister' | 'purge'): Promise<string[]> => {
      setRemovingIds((previous) => [...previous, project.id]);
      try {
        if (mode === 'unregister') {
          // The Settings surface refreshes via its own onChanged; purge
          // below guarantees its refresh in finally.
          await apiFetch(`/api/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' });
          return [];
        }
        const result = await apiFetch<{ deletedSessionIds: string[] }>(
          `/api/projects/${encodeURIComponent(project.id)}/purge`,
          { method: 'POST' },
        );
        for (const sessionId of result.deletedSessionIds) deletedIdsRef.current.add(sessionId);
        if (lastProjectIdRef.current === project.id) recordLastProject(null);
        projectsRef.current = projectsRef.current.filter((item) => item.id !== project.id);
        setProjects(projectsRef.current);
        try {
          await onSessionsRemoved(result.deletedSessionIds);
        } catch {
          throw new Error(
            `Project "${project.name}" was deleted, but local session cleanup failed. Reload the page if anything looks stale.`,
          );
        } finally {
          handleProjectsChanged();
        }
        return result.deletedSessionIds;
      } finally {
        setRemovingIds((previous) => previous.filter((id) => id !== project.id));
      }
    },
    [deletedIdsRef, handleProjectsChanged, onSessionsRemoved, recordLastProject],
  );

  const onProjectFilterChange = useCallback(
    (value: string) => {
      projectFilterRef.current = value;
      setProjectFilterState(value);
      if (value !== ALL_PROJECTS_FILTER && value !== SCRATCH_FILTER) recordLastProject(value);
    },
    [recordLastProject],
  );

  const openSettings = useCallback((section: SettingsSectionId, trigger?: HTMLElement) => {
    settingsTriggerRef.current =
      trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setSettingsSection(section);
    replaceSettingsParam(section);
  }, []);

  const selectSettingsSection = useCallback((section: SettingsSectionId) => {
    setSettingsSection(section);
    replaceSettingsParam(section);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsSection(null);
    replaceSettingsParam(null);
  }, []);

  const onConfigChanged = useCallback(() => {
    void refreshConfig().catch(() => undefined);
  }, [refreshConfig]);

  // New session always opens the chooser (when project folders exist on
  // this deployment) so the user picks a project, adds one, or takes
  // scratch; hosted deployments without project folders create directly.
  const requestNewSession = useCallback(() => {
    if (config?.projectsEnabled === false) {
      void handleNewSession(null);
      return;
    }
    setPickerOpen(true);
  }, [config?.projectsEnabled, handleNewSession]);

  // A sidebar filter preselects the picker: a specific active project or
  // scratch. The All-projects filter leaves the picker to its last-used
  // default, and a defined preselection is explicit enough that a late
  // last-project restore must not overwrite it.
  const pickerPreferredProjectId: string | null | undefined =
    projectFilter === SCRATCH_FILTER
      ? null
      : projectFilter !== ALL_PROJECTS_FILTER &&
          projects.some((project) => project.id === projectFilter && !project.archived)
        ? projectFilter
        : undefined;

  const confirmNewSession = useCallback(
    async (projectId: string | null, created?: ProjectRecord) => {
      setPickerOpen(false);
      if (created) await refreshProjects();
      if (projectId) recordLastProject(projectId);
      await handleNewSession(projectId);
      if (created) await refreshSessions();
    },
    [handleNewSession, recordLastProject, refreshProjects, refreshSessions],
  );

  const activeProject = session?.projectId
    ? (projects.find((project) => project.id === session.projectId) ?? null)
    : null;
  const effectiveWorkspace = session
    ? (activeProject?.path ??
      session.workspacePath ??
      `${config?.workspaceRoot ?? ''}/${session.id}`)
    : (config?.workspaceRoot ?? '');
  // The folder leads the subtitle so it survives narrow-header truncation:
  // a scratch session's path is its managed folder, and the no-session
  // composer works in the workspaces root.
  const headerSubtitle = session
    ? (activeProject ? `${activeProject.name} · ` : '') +
      `${effectiveWorkspace} · ${session.providerId} · ${session.model} · ${session.permissionMode} mode`
    : sessionLoadError
      ? `Workspace: ${effectiveWorkspace} · Failed to load session`
      : `Workspace: ${effectiveWorkspace} · No session selected`;

  const overlays = (
    <>
      {settingsSection && config ? (
        <SettingsWindow
          section={settingsSection}
          config={config}
          projects={projects}
          triggerRef={settingsTriggerRef}
          onSelectSection={selectSettingsSection}
          onClose={closeSettings}
          onConfigChanged={onConfigChanged}
          onProjectsChanged={handleProjectsChanged}
          projectRemoval={{ removeProject, removingIds }}
        />
      ) : null}
      {pickerOpen && config ? (
        <ProjectPicker
          projects={projects}
          preferredProjectId={pickerPreferredProjectId}
          lastProjectId={lastProjectId}
          projectsEnabled={config.projectsEnabled !== false}
          onConfirm={confirmNewSession}
          onCancel={() => setPickerOpen(false)}
          onPurgeProject={(project) => removeProject(project, 'purge')}
          removingIds={removingIds}
        />
      ) : null}
      {sessionDeleteDialog}
    </>
  );

  return {
    projects,
    projectFilter,
    onProjectFilterChange,
    requestNewSession,
    resolveLazyCreateProjectId,
    openSettings,
    settingsOpen: settingsSection !== null || pickerOpen,
    activeProject,
    effectiveWorkspace,
    headerSubtitle,
    overlays,
  };
}
