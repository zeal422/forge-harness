import path from 'node:path';
import type { ProjectRecord, SessionSummary } from './types';
import {
  canonicalPathKey,
  isPathInsideOrEqual,
  managedWorkspacePath,
  resolveSessionWorkspace,
} from './workspace';

interface SessionWorkspaceStore {
  getProject(id: string): { path: string } | null;
}

/**
 * Resolves a stored session summary to its workspace folder, looking the
 * project up through the store so folder changes apply immediately.
 */
export function resolveWorkspaceForSession(
  store: SessionWorkspaceStore,
  session: SessionSummary,
): string {
  const project = session.projectId ? store.getProject(session.projectId) : null;
  return resolveSessionWorkspace({
    sessionId: session.id,
    projectId: session.projectId ?? null,
    workspacePath: session.workspacePath ?? null,
    projectPath: project?.path ?? null,
    workspaceKind: session.workspaceKind ?? null,
  });
}

interface ManagedReferenceStore {
  listProjects(options: { includeArchived?: boolean }): ProjectRecord[];
  listSessions(limit?: number): SessionSummary[];
}

/**
 * True when a Forge-managed scratch folder is still referenced outside the
 * session being deleted: a registered project or another session keeps a
 * folder equal to or nested inside it (a project can live in a subfolder of
 * the managed directory, and deleting the scratch tree would remove it).
 * References outside the directory (parents, siblings) do not block cleanup.
 */
export function isManagedWorkspaceReferenced(
  store: ManagedReferenceStore,
  managedPath: string,
  excludeSessionId: string,
): boolean {
  const managedKey = canonicalPathKey(managedPath);
  const referencesDirectory = (candidate: string): boolean =>
    isPathInsideOrEqual(managedKey, canonicalPathKey(candidate));
  if (
    store
      .listProjects({ includeArchived: true })
      .some((project) => referencesDirectory(project.path))
  ) {
    return true;
  }
  return store
    .listSessions(1_000_000)
    .some(
      (other) =>
        other.id !== excludeSessionId &&
        !!other.workspacePath &&
        referencesDirectory(other.workspacePath),
    );
}

/**
 * The workspace a snapshot was captured in. Rows written before binding
 * existed carry no folder: scratch sessions have a derivable origin (the
 * managed path, or the kept folder snapshot), while project-owned sessions
 * (attached or detached) cannot prove their origin and return null
 * (restore refused), so an unbound snapshot never falls back to the
 * session's current folder after a move and unregister. Derivations are
 * canonical so a symlinked workspaces ancestor compares by real folder.
 */
export function snapshotBoundWorkspace(
  snapshotWorkspacePath: string | null,
  session: {
    id: string;
    projectId?: string | null;
    workspacePath?: string | null;
    workspaceKind?: string | null;
  },
): string | null {
  if (snapshotWorkspacePath) return snapshotWorkspacePath;
  if (session.projectId || session.workspaceKind === 'project') return null;
  const managed = canonicalPathKey(managedWorkspacePath(session.id));
  if (!session.workspacePath || canonicalPathKey(session.workspacePath) === managed) return managed;
  return canonicalPathKey(session.workspacePath);
}

/**
 * Delete ownership policy: only a scratch-owned session whose folder is
 * the managed path (or unset) may have that directory removed. Project
 * sessions, attached or detached, keep every file on disk.
 */
export function isDeletableScratchWorkspace(
  session: {
    projectId?: string | null;
    workspacePath?: string | null;
    workspaceKind?: string | null;
  },
  managedPath: string,
): boolean {
  return (
    session.workspaceKind !== 'project' &&
    !session.projectId &&
    (!session.workspacePath || path.resolve(session.workspacePath) === path.resolve(managedPath))
  );
}
