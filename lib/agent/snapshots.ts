/**
 * Workspace snapshots for undo: before a mutating tool call runs, the
 * current workspace state is captured (hashes plus bounded file contents);
 * afterwards the capture is diffed and, when anything changed, stored in the
 * snapshots table keyed by the assistant message id. Rewinding to a message
 * replays the stored before-state of every later snapshot in reverse order.
 *
 * Caps keep this safe on large workspaces: files over 256KB and captures past
 * 8MB of content are recorded as non-restorable instead of exhausting memory,
 * and noise directories (node_modules, .git, .next, .cache) are skipped.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isRealWorkspaceRoot } from '../workspace';

const NOISE_DIRECTORIES = new Set(['node_modules', '.git', '.next', '.cache']);

export const SNAPSHOT_MAX_FILES = 400;
export const SNAPSHOT_MAX_FILE_BYTES = 256 * 1024;
export const SNAPSHOT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

/** One restorable file: its workspace-relative path and the content BEFORE the change. */
export interface SnapshotFile {
  path: string;
  /** False means the file did not exist before (restore deletes it). */
  existed: boolean;
  /** null means the content was unreadable or too large to capture. */
  content: string | null;
}

export interface SnapshotCapture {
  hashes: Map<string, string | null>;
  contents: Map<string, string | null>;
  totalBytes: number;
}

export interface SnapshotDiff {
  changed: SnapshotFile[];
  totalPaths: number;
}

function listWorkspaceFiles(workspace: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, relative: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= SNAPSHOT_MAX_FILES) return;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (NOISE_DIRECTORIES.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(workspace, '');
  return files;
}

function readFileBounded(fullPath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > SNAPSHOT_MAX_FILE_BYTES) return null;
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch {
    return null;
  }
}

function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Captures the current workspace state. Contents are read eagerly (this runs
 * BEFORE any mutation) but bounded: once the total exceeds the cap, remaining
 * files keep a null content and can no longer be restored.
 */
export function captureSnapshotState(workspace: string): SnapshotCapture {
  const capture: SnapshotCapture = { hashes: new Map(), contents: new Map(), totalBytes: 0 };
  let budgetExhausted = false;
  for (const rel of listWorkspaceFiles(workspace)) {
    if (budgetExhausted) {
      // Past the budget the file is still tracked (so changes are detected)
      // but its content is unknown, meaning restore will report a skip.
      capture.contents.set(rel, null);
      capture.hashes.set(rel, null);
      continue;
    }
    const full = path.join(workspace, rel);
    const content = readFileBounded(full);
    capture.contents.set(rel, content);
    capture.hashes.set(rel, content === null ? null : hashContent(content));
    if (content !== null) {
      capture.totalBytes += Buffer.byteLength(content, 'utf8');
      if (capture.totalBytes > SNAPSHOT_MAX_TOTAL_BYTES) {
        budgetExhausted = true;
      }
    }
  }
  return capture;
}

/**
 * Compares the workspace against a pre-run capture. Returns one entry per
 * changed or deleted file with its before-state; unchanged files are omitted.
 */
export function diffSnapshot(before: SnapshotCapture, workspace: string): SnapshotDiff {
  const changed: SnapshotFile[] = [];
  const currentPaths = new Set<string>();
  for (const rel of listWorkspaceFiles(workspace)) {
    currentPaths.add(rel);
    const full = path.join(workspace, rel);
    const content = readFileBounded(full);
    const currentHash = content === null ? null : hashContent(content);
    if (before.hashes.get(rel) === currentHash) continue;
    changed.push({
      path: rel,
      existed: before.hashes.has(rel) && before.contents.get(rel) !== undefined,
      content: before.contents.get(rel) ?? null,
    });
  }
  // Files that existed before but are gone now.
  for (const [rel, hash] of before.hashes) {
    if (currentPaths.has(rel)) continue;
    if (hash === null && !before.contents.has(rel)) continue;
    changed.push({ path: rel, existed: true, content: before.contents.get(rel) ?? null });
  }
  return { changed, totalPaths: currentPaths.size };
}

export interface RestoreReport {
  restored: number;
  removed: number;
  skipped: string[];
}

function isInsideRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

let restoreTempCounter = 0;

/**
 * Writes captured before-state back into the workspace. Stored paths are
 * replayed after whatever the agent did since capture, including planting
 * symlinks, so containment is proven on real paths: parent directories are
 * created component by component and any component resolving outside the
 * workspace aborts that entry. The replacement is written to a temp file
 * in the validated parent and renamed over the entry (never written
 * through a final symlink or a shared hardlink inode), and failures
 * clean up the temp while preserving the current entry. Non-regular
 * targets on restore (a FIFO would block) are skipped, while delete
 * entries unlink whatever non-directory occupies the path. The rewind
 * route refuses while a run is active and restore runs synchronously
 * with no awaits in between, so no session process can mutate parents
 * during it; an external process racing it is outside supported topology.
 * Capture records no symlinks, so a planted link is never itself replayed;
 * a link occupying a captured path is renamed over and replaced instead.
 */
export function restoreSnapshotFiles(
  workspace: string,
  files: readonly SnapshotFile[],
): RestoreReport {
  const report: RestoreReport = { restored: 0, removed: 0, skipped: [] };
  const workspaceResolved = path.resolve(workspace);
  // The workspace root itself may have been deleted since capture:
  // recreate it so realpath proof below succeeds for root-level entries
  // instead of skipping every file.
  try {
    fs.mkdirSync(workspaceResolved, { recursive: true });
  } catch {
    // Fall through: the realpath fallback below keeps entries skipping.
  }
  // mkdir through a planted root symlink succeeds, so validate after it:
  // workspaceReal from a symlinked root would anchor containment to the
  // link target and restore/delete would operate outside the workspace.
  const rootTrusted = isRealWorkspaceRoot(workspaceResolved);
  let workspaceReal: string;
  try {
    workspaceReal = fs.realpathSync(workspaceResolved);
  } catch {
    workspaceReal = workspaceResolved;
  }
  // Creates the parent chain one component at a time, refusing any
  // existing component whose real path escapes the workspace. Returns the
  // real parent directory, or null when the entry must be skipped.
  const ensureParentInside = (full: string): string | null => {
    const relativeDir = path.relative(workspaceResolved, path.dirname(full));
    let current = workspaceResolved;
    for (const part of relativeDir ? relativeDir.split(path.sep) : []) {
      if (part === '' || part === '.') continue;
      current = path.join(current, part);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(current);
      } catch {
        fs.mkdirSync(current);
        continue;
      }
      // Capture records no symlink destinations, so a substituted symlink
      // parent can never be verified against the captured location, even
      // when it resolves inside the workspace. Final-component links are
      // handled separately by the caller (replaced, never written through).
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return null;
      }
    }
    const realParent = fs.realpathSync(path.dirname(full));
    return isInsideRoot(workspaceReal, realParent) ? realParent : null;
  };
  // Delete entries get the same parent rule: a substituted symlink parent
  // cannot be verified against the captured destination, so skip instead
  // of deleting through it. A missing component means nothing to delete.
  const hasSymlinkParent = (full: string): boolean => {
    const relativeDir = path.relative(workspaceResolved, path.dirname(full));
    let current = workspaceResolved;
    for (const part of relativeDir ? relativeDir.split(path.sep) : []) {
      if (part === '' || part === '.') continue;
      current = path.join(current, part);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) return true;
      } catch {
        return false;
      }
    }
    return false;
  };
  for (const file of files) {
    const full = path.resolve(workspace, file.path);
    const relative = path.relative(workspaceResolved, full);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      continue;
    }
    if (!rootTrusted) {
      report.skipped.push(file.path);
      continue;
    }
    if (!file.existed) {
      try {
        const parent = path.dirname(full);
        if (hasSymlinkParent(full)) {
          report.skipped.push(file.path);
          continue;
        }
        if (fs.existsSync(parent) && !isInsideRoot(workspaceReal, fs.realpathSync(parent))) {
          report.skipped.push(file.path);
          continue;
        }
        let stat: fs.Stats | undefined;
        try {
          stat = fs.lstatSync(full);
        } catch {
          stat = undefined;
        }
        if (!stat) continue;
        if (stat.isDirectory()) {
          fs.rmSync(full, { force: true, recursive: true });
        } else {
          // Files and symlinks (a symlink unlinks itself, never its target).
          fs.unlinkSync(full);
        }
        report.removed += 1;
      } catch {
        report.skipped.push(file.path);
      }
      continue;
    }
    if (file.content === null) {
      report.skipped.push(file.path);
      continue;
    }
    let tmpPath: string | null = null;
    try {
      const realParent = ensureParentInside(full);
      if (realParent === null) {
        report.skipped.push(file.path);
        continue;
      }
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(full);
      } catch {
        stat = undefined;
      }
      if (stat && !stat.isFile() && !stat.isSymbolicLink()) {
        // Directories, FIFOs, sockets and devices: writing to a FIFO would
        // block until a reader appears, so only regular files restore. A
        // final symlink is replaced by rename, never written through, and
        // a hardlinked name renames over only its own directory entry, so
        // other links keep the old inode untouched.
        report.skipped.push(file.path);
        continue;
      }
      const preserveMode = stat?.isFile() ? stat.mode & 0o7777 : undefined;
      // Exclusive-create the temp file in the validated parent first and
      // record ownership only once creation succeeds, then write through
      // the descriptor and rename over the entry. A failed write leaves
      // the current entry intact; the catch removes only our temp file
      // and never a pre-existing collision entry.
      for (let attempt = 0; attempt < 10 && tmpPath === null; attempt += 1) {
        const candidate = path.join(
          realParent,
          `.forge-restore-${process.pid}-${restoreTempCounter++}.tmp`,
        );
        let fd: number;
        try {
          fd = fs.openSync(
            candidate,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            preserveMode ?? 0o666,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          continue;
        }
        tmpPath = candidate;
        try {
          const buffer = Buffer.from(file.content, 'utf8');
          let offset = 0;
          while (offset < buffer.length) {
            const written = fs.writeSync(fd, buffer, offset, buffer.length - offset, offset);
            if (written === 0) throw new Error('restore temp write made no progress');
            offset += written;
          }
        } finally {
          fs.closeSync(fd);
        }
      }
      if (tmpPath === null) throw new Error('restore temp file collision');
      // Creation mode is umask-masked; chmod the temp file (not the entry)
      // so the renamed inode carries the preserved bits exactly.
      if (preserveMode !== undefined) fs.chmodSync(tmpPath, preserveMode);
      fs.renameSync(tmpPath, full);
      tmpPath = null;
      report.restored += 1;
    } catch {
      if (tmpPath !== null) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Temp already gone or unremovable; the entry stays skipped.
        }
      }
      report.skipped.push(file.path);
    }
  }
  return report;
}
