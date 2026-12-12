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

/** Writes captured before-state back into the workspace. */
export function restoreSnapshotFiles(
  workspace: string,
  files: readonly SnapshotFile[],
): RestoreReport {
  const report: RestoreReport = { restored: 0, removed: 0, skipped: [] };
  for (const file of files) {
    const full = path.resolve(workspace, file.path);
    const relative = path.relative(path.resolve(workspace), full);
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    if (!file.existed) {
      try {
        fs.rmSync(full, { force: true, recursive: true });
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
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, file.content, 'utf8');
      report.restored += 1;
    } catch {
      report.skipped.push(file.path);
    }
  }
  return report;
}
