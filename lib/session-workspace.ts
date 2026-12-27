import fs from 'node:fs';
import path from 'node:path';
import type { ProjectRecord, SessionSummary } from './types';
import {
  canonicalPathKey,
  canonicalPathOrNull,
  getWorkspacePath,
  isPathInsideOrEqual,
  managedWorkspacePath,
  resolveSessionWorkspace,
  resolveWorkspacesRoot,
  WorkspaceError,
} from './workspace';

export interface ScratchWorkspaceIdentity {
  canonicalPath: string;
  dev: bigint;
  ino: bigint;
}

/**
 * Identity of the managed scratch folder for a session, captured through
 * the same creation/resolution path that creates the folder. Returns null
 * when the folder cannot be established as a real directory.
 */
export function captureScratchWorkspaceIdentity(
  sessionId: string,
): ScratchWorkspaceIdentity | null {
  try {
    const canonicalPath = getWorkspacePath(sessionId);
    const stat = fs.statSync(canonicalPath, { bigint: true });
    return stat.isDirectory() ? { canonicalPath, dev: stat.dev, ino: stat.ino } : null;
  } catch {
    return null;
  }
}

/**
 * Recovers a folder stranded in a `.forge-delete-*` cleanup dir inside the
 * pinned parent after a failed claimed removal. Only entries that lstat
 * proves are real directories matching the recorded dev/ino are removed;
 * any unreadable, symlinked, non-directory, or mismatched claimed entry
 * fails closed ('mismatch') with nothing deleted.
 */
export function recoverStrandedClaims(
  fdParent: number,
  identity: ScratchWorkspaceIdentity,
): 'absent' | 'recovered' | 'mismatch' | 'failed' {
  const scanDir = `/proc/self/fd/${fdParent}`;
  let entries: string[];
  try {
    entries = fs.readdirSync(scanDir);
  } catch {
    return 'failed';
  }
  const stranded: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith('.forge-delete-')) continue;
    const entryPath = `${scanDir}/${entry}`;
    let entryStat: fs.BigIntStats;
    try {
      entryStat = fs.lstatSync(entryPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'mismatch';
      continue;
    }
    if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) return 'mismatch';
    const candidate = `${entryPath}/${path.basename(identity.canonicalPath)}`;
    let candidateStat: fs.BigIntStats;
    try {
      candidateStat = fs.lstatSync(candidate, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        try {
          fs.rmdirSync(entryPath);
        } catch {
          // Best effort: an empty leftover cleanup dir is harmless.
        }
        continue;
      }
      return 'mismatch';
    }
    if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) return 'mismatch';
    if (candidateStat.dev !== identity.dev || candidateStat.ino !== identity.ino) {
      return 'mismatch';
    }
    stranded.push(candidate);
  }
  try {
    for (const candidate of stranded) {
      fs.rmSync(candidate, { recursive: true, force: true });
      try {
        fs.rmdirSync(path.dirname(candidate));
      } catch {
        // Best effort: the claimed folder itself is already gone.
      }
    }
  } catch {
    return 'failed';
  }
  return stranded.length > 0 ? 'recovered' : 'absent';
}

interface SessionWorkspaceStore {
  getProject(id: string): { path: string } | null;
  getScratchWorkspaceIdentity?(sessionId: string): ScratchWorkspaceIdentity | null;
  recordScratchWorkspaceIdentity?(
    sessionId: string,
    identity?: ScratchWorkspaceIdentity,
  ): ScratchWorkspaceIdentity | null;
  transitionScratchWorkspaceIdentity?(
    sessionId: string,
    expected: ScratchWorkspaceIdentity,
    next: ScratchWorkspaceIdentity,
  ): boolean;
}

/**
 * Resolves a stored session summary to its workspace folder, looking the
 * project up through the store so folder changes apply immediately.
 */
export function resolveWorkspaceForSession(
  store: SessionWorkspaceStore,
  session: SessionSummary,
  options?: { allowMissingScratchFolder?: boolean },
): string {
  const project = session.projectId ? store.getProject(session.projectId) : null;
  // A recorded scratch identity binds this session to its original
  // folder: verify before resolution can create or acknowledge anything,
  // so a same-path replacement or retargeted root fails closed here.
  // Callers that must recreate a deleted folder to restore into it
  // (rewind after root loss) opt in with allowMissingScratchFolder; an
  // existing-but-different folder still rejects even then.
  let scratchWasMissing = false;
  let recordedIdentity: ScratchWorkspaceIdentity | null = null;
  if (!session.projectId && session.workspaceKind !== 'project') {
    const existing = store.getScratchWorkspaceIdentity?.(session.id);
    recordedIdentity = existing ?? null;
    if (existing) {
      let verified = false;
      let missing = false;
      try {
        const canonical = canonicalPathOrNull(managedWorkspacePath(session.id));
        if (canonical === null) {
          missing = true;
          scratchWasMissing = true;
        } else if (canonical === existing.canonicalPath) {
          const stat = fs.statSync(canonical, { bigint: true });
          verified = stat.isDirectory() && stat.dev === existing.dev && stat.ino === existing.ino;
        }
      } catch {
        verified = false;
      }
      if (missing && options?.allowMissingScratchFolder) {
        // Recovery may only recreate under the recorded canonical root:
        // verify before resolution creates anything in a retargeted root.
        if (canonicalPathOrNull(resolveWorkspacesRoot()) !== path.dirname(existing.canonicalPath)) {
          throw new WorkspaceError(
            'The scratch workspace identity no longer matches this session; refusing to use the changed workspace folder.',
            'WORKSPACE_CHANGED',
          );
        }
      }
      if (!verified && !(missing && options?.allowMissingScratchFolder)) {
        throw new WorkspaceError(
          'The scratch workspace identity no longer matches this session; refusing to use the changed workspace folder.',
          'WORKSPACE_CHANGED',
        );
      }
    }
  }
  const resolved = resolveSessionWorkspace({
    sessionId: session.id,
    projectId: session.projectId ?? null,
    workspacePath: session.workspacePath ?? null,
    projectPath: project?.path ?? null,
    workspaceKind: session.workspaceKind ?? null,
  });
  // Scratch identity lifecycle: a recorded identity is never rebound to a
  // different folder here (a retargeted root keeps the original record,
  // and deletion/resolution guards downstream fail closed on it).
  // Pre-v6 legacy rows (no record) backfill once, captured from this
  // resolved path itself so recorded and resolved are the same directory.
  if (!session.projectId && session.workspaceKind !== 'project') {
    const existing = recordedIdentity;
    if (existing && scratchWasMissing) {
      // Deleted-root recovery recreated the folder at the recorded path:
      // transition the record to the recreated directory's identity so
      // later resolution and deletion bind to it. A different canonical
      // path (retargeted root) still rejects, and a failed conditional
      // transition fails closed rather than acknowledging unrecorded state.
      let transitioned = false;
      try {
        if (resolved === existing.canonicalPath) {
          const stat = fs.statSync(resolved, { bigint: true });
          transitioned =
            stat.isDirectory() &&
            store.transitionScratchWorkspaceIdentity?.(session.id, existing, {
              canonicalPath: resolved,
              dev: stat.dev,
              ino: stat.ino,
            }) === true;
        }
      } catch {
        transitioned = false;
      }
      if (!transitioned) {
        throw new WorkspaceError(
          'The scratch workspace identity no longer matches this session; refusing to use the changed workspace folder.',
          'WORKSPACE_CHANGED',
        );
      }
    } else if (!existing && store.recordScratchWorkspaceIdentity) {
      try {
        const stat = fs.statSync(resolved, { bigint: true });
        if (stat.isDirectory()) {
          store.recordScratchWorkspaceIdentity(session.id, {
            canonicalPath: resolved,
            dev: stat.dev,
            ino: stat.ino,
          });
        }
      } catch {
        // Unrecorded stays null: deletion fails closed until a later
        // resolution can establish the identity from its resolved path.
      }
    }
  }
  return resolved;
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
