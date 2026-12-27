import fs from 'node:fs';
import path from 'node:path';
import { canonicalPathKey } from './workspace';

/**
 * Identity of a workspace folder captured at run start. The retained
 * directory descriptor (where the platform offers one) pins the captured
 * folder itself, not just its path: while it stays open the inode cannot
 * be reused by a replacement directory, and the descriptor-link check in
 * assert catches a deletion or rename even if dev/ino numbers are reused.
 */
export interface WorkspaceIdentity {
  canonicalPath: string;
  // BigInt stats: dev/ino exceed the safe-integer range on some filesystems,
  // where Number would silently compare unequal identities as equal.
  dev: bigint;
  ino: bigint;
  /**
   * Open descriptor for the captured directory, null on platforms without
   * directory descriptors, and -1 once released. Asserting a released
   * identity fails closed instead of downgrading to stat-only checks.
   */
  fd?: number | null;
}

const WORKSPACE_CHANGED_MESSAGE = 'Workspace path changed during the run; refusing to continue.';

/**
 * Captures a workspace folder's canonical path and directory identity.
 * Async phases of a run (MCP startup, client creation, setup) read config
 * and rules from the workspace afterwards, so a folder swapped under the
 * path during those awaits must be detected before anything else reads
 * through it: captured trust and loaded config describe the original.
 * The caller releases the descriptor with releaseWorkspaceIdentity.
 */
export function captureWorkspaceIdentity(workspace: string): WorkspaceIdentity {
  const canonicalPath = canonicalPathKey(workspace);
  // Capture only a path that already is its canonical identity. A
  // symlinked or redirected path is rejected here rather than recorded,
  // so a swap that lands before capture can never be blessed as the
  // folder the run started in.
  if (canonicalPath !== path.resolve(workspace)) throw new Error(WORKSPACE_CHANGED_MESSAGE);
  let stat: fs.BigIntStats;
  try {
    stat = fs.statSync(canonicalPath, { bigint: true });
  } catch {
    throw new Error(WORKSPACE_CHANGED_MESSAGE);
  }
  if (!stat.isDirectory()) throw new Error(WORKSPACE_CHANGED_MESSAGE);
  const oDirectory: number | undefined = fs.constants.O_DIRECTORY;
  // Platforms without directory descriptors keep the stat-only identity.
  if (oDirectory === undefined) {
    return { canonicalPath, dev: stat.dev, ino: stat.ino, fd: null };
  }
  // NOFOLLOW keeps a symlink landed after the stat from being opened as
  // the workspace, and NONBLOCK avoids blocking on a swapped special file.
  // A constant missing on some platform reads as 0 in the bitwise flags.
  const flags =
    fs.constants.O_RDONLY | oDirectory | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = fs.openSync(canonicalPath, flags);
  } catch {
    // Descriptor platforms fail closed: a folder that cannot be pinned
    // must not silently downgrade to the weaker stat-only identity.
    throw new Error(WORKSPACE_CHANGED_MESSAGE);
  }
  try {
    const handleStat = fs.fstatSync(fd, { bigint: true });
    if (!handleStat.isDirectory() || handleStat.dev !== stat.dev || handleStat.ino !== stat.ino) {
      throw new Error(WORKSPACE_CHANGED_MESSAGE);
    }
  } catch {
    try {
      fs.closeSync(fd);
    } catch {
      // Best effort: the capture failure below is what matters.
    }
    throw new Error(WORKSPACE_CHANGED_MESSAGE);
  }
  return { canonicalPath, dev: stat.dev, ino: stat.ino, fd };
}

/**
 * Throws when the workspace no longer resolves to the captured folder:
 * a symlink swap (canonical path changed), a missing folder, a renamed
 * or deleted original (descriptor link moved), or a replacement
 * directory at the same path (device/inode changed, or the descriptor
 * no longer names the captured path).
 */
export function assertWorkspaceIdentity(workspace: string, identity: WorkspaceIdentity): void {
  if (canonicalPathKey(workspace) !== identity.canonicalPath) {
    throw new Error(WORKSPACE_CHANGED_MESSAGE);
  }
  const fd = identity.fd;
  if (fd !== undefined && fd !== null) {
    let handleStat: fs.BigIntStats;
    try {
      handleStat = fs.fstatSync(fd, { bigint: true });
    } catch {
      throw new Error(WORKSPACE_CHANGED_MESSAGE);
    }
    if (
      !handleStat.isDirectory() ||
      handleStat.dev !== identity.dev ||
      handleStat.ino !== identity.ino
    ) {
      throw new Error(WORKSPACE_CHANGED_MESSAGE);
    }
    // Where procfs exposes descriptor links, the link names the folder the
    // descriptor refers to: a deleted folder reads back with a "(deleted)"
    // suffix and a renamed one under its new path, so a replacement at the
    // captured path rejects even when its dev/ino were reused. Without
    // procfs the open descriptor alone still blocks inode reuse.
    let link: string | null = null;
    try {
      link = fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      link = null;
    }
    if (link !== null && link !== identity.canonicalPath) {
      throw new Error(WORKSPACE_CHANGED_MESSAGE);
    }
  }
  let stat: fs.BigIntStats;
  try {
    stat = fs.statSync(identity.canonicalPath, { bigint: true });
  } catch {
    throw new Error(WORKSPACE_CHANGED_MESSAGE);
  }
  if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino) {
    throw new Error(WORKSPACE_CHANGED_MESSAGE);
  }
}

/**
 * Closes the retained descriptor, if any. Idempotent and non-throwing:
 * run teardown calls it on every exit path, including paths that never
 * opened a descriptor or already released it.
 */
export function releaseWorkspaceIdentity(identity: WorkspaceIdentity): void {
  const fd = identity.fd;
  // Mark released first, including stat-only identities: asserting a
  // released identity must fail closed the same way for every shape.
  identity.fd = -1;
  if (fd === undefined || fd === null || fd < 0) return;
  try {
    fs.closeSync(fd);
  } catch {
    // Already closed elsewhere; releasing twice must stay a no-op.
  }
}
