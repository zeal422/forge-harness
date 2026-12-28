import fs from 'node:fs';
import path from 'node:path';
import type { SessionSummary } from './types';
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
  /** Birth time ns when recorded nonzero; see the sessions repository. */
  birthtimeNs?: bigint | null;
}

/** Probe-confirmed 'genuine'/'fallback'; 'unknown' = probe itself failed. */
export type BirthtimeCapability = 'genuine' | 'fallback' | 'unknown';

const birthtimeCapabilityCache = new Map<string, Exclude<BirthtimeCapability, 'unknown'>>();

function isGenuineCapability(capability: BirthtimeCapability | boolean): boolean {
  return capability === true || capability === 'genuine';
}

function isFallbackCapability(capability: BirthtimeCapability | boolean): boolean {
  return capability === false || capability === 'fallback';
}

/**
 * Proven by a disposable-file probe: statx birth stays fixed across a
 * metadata change (ctime advances); the libuv fallback tracks ctime. A
 * fresh genuine folder has birth == ctime, so only this probe tells them
 * apart. Verdicts cache by device, bounding growth and pinning
 * `/proc/self/fd/<n>` spellings; failures stay 'unknown' uncached.
 */
export function birthtimeCapability(dir: string): BirthtimeCapability {
  let cacheKey = `path:${dir}`;
  let expectedDev: bigint | null = null;
  try {
    expectedDev = fs.statSync(dir, { bigint: true }).dev;
    cacheKey = `dev:${expectedDev.toString()}`;
  } catch {
    // Unstattable path: the probe below reports 'unknown' as well.
  }
  const cached = birthtimeCapabilityCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let result: BirthtimeCapability = 'unknown';
  let probePath: string | null = null;
  let probeFd: number | null = null;
  let probeDev: bigint | null = null;
  let probeIno: bigint | null = null;
  try {
    probePath = path.join(
      dir,
      `.forge-birth-probe-${process.pid}-${Math.random().toString(36).slice(2)}`,
    );
    // Exclusive creation plus fd-based ops: a swapped-in symlink cannot
    // redirect the chmod, and a pre-existing path fails as 'unknown'.
    probeFd = fs.openSync(
      probePath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600,
    );
    const before = fs.fstatSync(probeFd, { bigint: true });
    probeDev = before.dev;
    probeIno = before.ino;
    let after = before;
    for (let attempt = 0; attempt < 100 && after.ctimeNs === before.ctimeNs; attempt += 1) {
      fs.fchmodSync(probeFd, 0o600);
      after = fs.fstatSync(probeFd, { bigint: true });
    }
    if (expectedDev !== null && before.dev !== expectedDev) {
      // Moved devices between key stat and probe: another filesystem's
      // verdict must not cache under this key (cleanup still runs).
      result = 'unknown';
    } else if (after.ctimeNs === before.ctimeNs) {
      // The metadata clock never moved: nothing was proven either way.
      result = 'unknown';
    } else if (after.birthtimeNs === before.birthtimeNs) {
      // Birth held still across the advance (steady zero confirms fallback).
      result = before.birthtimeNs > 0n ? 'genuine' : 'fallback';
    } else if (after.birthtimeNs === after.ctimeNs) {
      result = 'fallback';
    } else {
      result = 'unknown';
    }
  } catch {
    result = 'unknown';
  } finally {
    if (probeFd !== null) {
      // A throw before identity capture must not strand the probe file:
      // re-capture the descriptor identity here for the cleanup below.
      if (probeDev === null || probeIno === null) {
        try {
          const stat = fs.fstatSync(probeFd, { bigint: true });
          probeDev = stat.dev;
          probeIno = stat.ino;
        } catch {
          // Identity unprovable: the probe file is left behind.
        }
      }
      try {
        fs.closeSync(probeFd);
      } catch {
        // Best effort: the descriptor is released during teardown anyway.
      }
    }
    // Unlink only the regular file this call created (descriptor-proven);
    // a pre-existing or swapped-in path is left untouched.
    if (probePath && probeDev !== null && probeIno !== null) {
      try {
        const current = fs.lstatSync(probePath, { bigint: true });
        if (
          !current.isSymbolicLink() &&
          current.isFile() &&
          current.dev === probeDev &&
          current.ino === probeIno
        ) {
          fs.unlinkSync(probePath);
        }
      } catch {
        // Best effort: a leftover probe file is harmless.
      }
    }
  }
  if (result !== 'unknown') birthtimeCapabilityCache.set(cacheKey, result);
  return result;
}

/** True only on a probe-confirmed genuine creation-time filesystem. */
export function hasGenuineBirthtime(dir: string): boolean {
  return birthtimeCapability(dir) === 'genuine';
}

/** Recording-worthy birth time: positive when genuine, else null. */
export function stableBirthtimeNs(
  stat: fs.BigIntStats,
  capability: BirthtimeCapability | boolean,
): bigint | null {
  return isGenuineCapability(capability) && stat.birthtimeNs > 0n ? stat.birthtimeNs : null;
}

/** Recorded birth: enforced genuine, ignored on fallback, rejects unknown. */
export function identityMatchesStat(
  identity: ScratchWorkspaceIdentity,
  stat: fs.BigIntStats,
  capability: BirthtimeCapability | boolean = 'genuine',
): boolean {
  if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
  if (identity.birthtimeNs && identity.birthtimeNs > 0n) {
    if (isGenuineCapability(capability)) return stat.birthtimeNs === identity.birthtimeNs;
    if (isFallbackCapability(capability)) return true;
    return false;
  }
  return true;
}

/** Managed scratch identity via the creation path; null if not a directory. */
export function captureScratchWorkspaceIdentity(
  sessionId: string,
): ScratchWorkspaceIdentity | null {
  try {
    const canonicalPath = getWorkspacePath(sessionId);
    const stat = fs.statSync(canonicalPath, { bigint: true });
    return stat.isDirectory()
      ? {
          canonicalPath,
          dev: stat.dev,
          ino: stat.ino,
          birthtimeNs: stableBirthtimeNs(stat, birthtimeCapability(canonicalPath)),
        }
      : null;
  } catch {
    return null;
  }
}

/** Recovers stranded claims: only lstat-proven matches; else fail closed. */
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
    if (!identityMatchesStat(identity, candidateStat, birthtimeCapability(scanDir))) {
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

/** Resolves a session summary to its workspace via the store. */
export function resolveWorkspaceForSession(
  store: SessionWorkspaceStore,
  session: SessionSummary,
  options?: { allowMissingScratchFolder?: boolean },
): string {
  const project = session.projectId ? store.getProject(session.projectId) : null;
  // A recorded identity binds the session to its original folder: verify
  // before resolution creates anything. allowMissingScratchFolder opts
  // into recreation (rewind); a different existing folder still rejects.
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
          verified = identityMatchesStat(existing, stat, birthtimeCapability(canonical));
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
  // Lifecycle: never rebind a recorded identity; pre-v6 rows backfill here.
  if (!session.projectId && session.workspaceKind !== 'project') {
    const existing = recordedIdentity;
    if (existing && scratchWasMissing) {
      // Deleted-root recovery: transition the record to the recreated folder.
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
              birthtimeNs: stableBirthtimeNs(stat, birthtimeCapability(resolved)),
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
            birthtimeNs: stableBirthtimeNs(stat, birthtimeCapability(resolved)),
          });
        }
      } catch {
        // Unrecorded stays null: deletion fails closed until a later
        // resolution can establish the identity from its resolved path.
      }
    } else if (existing && !existing.birthtimeNs && store.transitionScratchWorkspaceIdentity) {
      // Legacy record: dev/ino already verified this folder, so adopt its
      // birth time without rebinding to any other folder.
      try {
        const stat = fs.statSync(resolved, { bigint: true });
        const capability = birthtimeCapability(resolved);
        const stableBirthtime = stableBirthtimeNs(stat, capability);
        if (stableBirthtime && identityMatchesStat(existing, stat, capability)) {
          store.transitionScratchWorkspaceIdentity(session.id, existing, {
            ...existing,
            birthtimeNs: stableBirthtime,
          });
        }
      } catch {
        // Best effort: the dev/ino record still protects later checks.
      }
    }
  }
  return resolved;
}

interface ManagedReferenceStore {
  managedReferencePaths(
    managedKey: string,
    excludeSessionId: string,
  ): { projects: string[]; sessions: string[] };
  managedReferenceCandidatePaths(excludeSessionId: string): {
    projects: string[];
    sessions: string[];
  };
}

/** True when a project or other session references inside the managed folder. */
export function isManagedWorkspaceReferenced(
  store: ManagedReferenceStore,
  managedPath: string,
  excludeSessionId: string,
): boolean {
  const managedKey = canonicalPathKey(managedPath);
  const canonicalCache = new Map<string, string>();
  const referencesDirectory = (candidate: string): boolean => {
    let key = canonicalCache.get(candidate);
    if (key === undefined) {
      key = canonicalPathKey(candidate);
      canonicalCache.set(candidate, key);
    }
    return isPathInsideOrEqual(managedKey, key);
  };
  // Bounded SQL prefilter first, then canonical verification.
  const lexical = store.managedReferencePaths(managedKey, excludeSessionId);
  if (lexical.projects.some(referencesDirectory) || lexical.sessions.some(referencesDirectory)) {
    return true;
  }
  // Alias fallback: canonicalize distinct candidate folders so symlink
  // references inside the managed folder still block deletion.
  const candidates = store.managedReferenceCandidatePaths(excludeSessionId);
  return (
    candidates.projects.some(referencesDirectory) || candidates.sessions.some(referencesDirectory)
  );
}

/** Snapshot origin: managed path for scratch, null for project rows. */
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

/** Only scratch-owned sessions at the managed path may be removed. */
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
