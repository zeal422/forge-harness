import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isVercelDeployment } from './deploy-target';

export class WorkspaceError extends Error {
  readonly code: string;

  constructor(message: string, code = 'WORKSPACE_ERROR') {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export function resolveWorkspacesRoot(): string {
  return path.resolve(
    process.env.HARNESS_WORKSPACES ??
      (isVercelDeployment()
        ? path.join(os.tmpdir(), 'forge-workspaces')
        : path.join(/*turbopackIgnore: true*/ process.cwd(), 'workspaces')),
  );
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * True only when the workspace root itself is a real directory. Containment
 * proofs anchor on this root's realpath, so a symlink planted at the root
 * (by a command running in the workspace) would silently re-anchor every
 * check to the link target. Ancestor symlinks (a linked workspaces root or
 * temp directory) are fine; only the root component itself is judged.
 */
export function isRealWorkspaceRoot(workspace: string): boolean {
  try {
    const stat = fs.lstatSync(path.resolve(workspace));
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Lexical managed-scratch path for a session id, without creating anything. */
export function managedWorkspacePath(sessionId: string): string {
  // Session ids become directory names; anything with separators or `..`
  // would escape the workspaces root, so reject it before joining.
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new WorkspaceError(
      `Invalid session id "${sessionId}". Session ids may contain letters, digits, dots, dashes and underscores only.`,
      'INVALID_SESSION_ID',
    );
  }
  return path.join(/*turbopackIgnore: true*/ resolveWorkspacesRoot(), sessionId);
}

export function getWorkspacePath(sessionId: string): string {
  const workspace = managedWorkspacePath(sessionId);
  fs.mkdirSync(workspace, { recursive: true });
  if (!isRealWorkspaceRoot(workspace)) {
    throw new WorkspaceError(
      `Workspace "${sessionId}" is not a real directory; refusing a symlinked workspace root.`,
      'WORKSPACE_ROOT_UNTRUSTED',
    );
  }
  // Return the canonical folder, not the lexical alias: snapshot capture
  // binds this path, and a symlinked workspaces ancestor retargeted later
  // must compare unequal at rewind instead of matching through the alias.
  return canonicalPathKey(workspace);
}

/**
 * Canonical comparison key for workspace identity: the realpath when the
 * folder exists, else the lexical resolution. Two sessions sharing one
 * folder through different spellings (symlinked ancestors in the managed
 * root, a trailing separator) compare equal exactly when they name the
 * same directory on disk today.
 */
export function canonicalPathKey(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(/*turbopackIgnore: true*/ resolved);
  } catch {
    return resolved;
  }
}

/**
 * Canonical path, or null when resolution fails (missing or dangling):
 * trust writes fail closed on null instead of blessing the lexical
 * fallback key canonicalPathKey returns for a folder that is not there.
 */
export function canonicalPathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(/*turbopackIgnore: true*/ path.resolve(target));
  } catch {
    return null;
  }
}

export function sameCanonicalPath(left: string, right: string): boolean {
  return canonicalPathKey(left) === canonicalPathKey(right);
}

/**
 * True when two workspace references name the same folder without following
 * symlinks: snapshot binding compares the path a session resolved to at
 * capture time against the path it resolves to now, so an old folder later
 * replaced by a symlink to the new one stays a different workspace.
 */
export function sameWorkspacePath(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

/**
 * Lexical containment check: true when candidate is root itself or lies
 * inside root. Used for workspace overlap and managed-directory reference
 * checks, where a parent or sibling must never count as a match.
 */
export function isPathInsideOrEqual(root: string, candidate: string): boolean {
  const base = path.resolve(root);
  const target = path.resolve(candidate);
  const relative = path.relative(base, target);
  if (relative === '') return true;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** True when two workspaces are equal or one contains the other. */
export function workspacesOverlap(left: string, right: string): boolean {
  const leftKey = canonicalPathKey(left);
  const rightKey = canonicalPathKey(right);
  return isPathInsideOrEqual(leftKey, rightKey) || isPathInsideOrEqual(rightKey, leftKey);
}

/**
 * A chosen project folder must stay a real directory at its canonical path.
 * Project paths are stored through realpath, so a symlink planted at the
 * folder root after registration fails this check instead of silently
 * re-anchoring containment to the link target. Missing folders refuse
 * rather than being recreated: the folder is the user's, not Forge's.
 * The realpath must still equal the stored canonical path: replacing a
 * parent directory with a symlink to an outside folder keeps the final
 * component a real directory, so the lstat checks alone would pass while
 * every file operation lands outside the registered folder.
 */
export function assertProjectFolder(folder: string): string {
  const resolved = path.resolve(folder);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(/*turbopackIgnore: true*/ resolved);
  } catch {
    throw new WorkspaceError(
      `Project folder "${resolved}" does not exist. Re-select the folder in Settings > Projects.`,
      'PROJECT_FOLDER_MISSING',
    );
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkspaceError(
      `Project folder "${resolved}" is not a real directory; refusing a symlinked or missing folder. Re-select the folder in Settings > Projects.`,
      'PROJECT_FOLDER_MISSING',
    );
  }
  let real: string;
  try {
    real = fs.realpathSync(/*turbopackIgnore: true*/ resolved);
  } catch {
    throw new WorkspaceError(
      `Project folder "${resolved}" does not exist. Re-select the folder in Settings > Projects.`,
      'PROJECT_FOLDER_MISSING',
    );
  }
  if (real !== resolved) {
    throw new WorkspaceError(
      `Project folder "${resolved}" now resolves to "${real}"; refusing a folder redirected through a parent symlink. Re-select the folder in Settings > Projects.`,
      'PROJECT_FOLDER_REDIRECTED',
    );
  }
  return resolved;
}

export interface SessionWorkspaceRef {
  sessionId: string;
  projectId?: string | null;
  workspacePath?: string | null;
  /** Current folder of the owning project, when the session is attached to one. */
  projectPath?: string | null;
  /**
   * Persistent ownership: a project-owned snapshot that equals the managed
   * path must pass the project-folder assertion instead of falling into the
   * recreating scratch branch.
   */
  workspaceKind?: 'scratch' | 'project' | null;
}

/**
 * The one workspace resolution path for every session-scoped caller.
 * Attached sessions run in the project's current folder; detached sessions
 * (project unregistered) keep their last folder snapshot; scratch sessions
 * keep the managed workspaces/<sessionId> behavior. A scratch-owned snapshot
 * that points at the managed path resolves through the scratch branch so the
 * directory is created and trust-checked exactly as before; a project-owned
 * snapshot at the same path is asserted as a user folder instead.
 */
export function resolveSessionWorkspace(ref: SessionWorkspaceRef): string {
  if (ref.projectId && ref.projectPath) {
    return assertProjectFolder(ref.projectPath);
  }
  if (ref.workspacePath) {
    const snapshot = path.resolve(ref.workspacePath);
    if (snapshot === managedWorkspacePath(ref.sessionId) && ref.workspaceKind !== 'project') {
      return getWorkspacePath(ref.sessionId);
    }
    return assertProjectFolder(snapshot);
  }
  if (ref.projectId) {
    throw new WorkspaceError(
      'The project for this session no longer exists and no folder snapshot was kept.',
      'PROJECT_FOLDER_MISSING',
    );
  }
  return getWorkspacePath(ref.sessionId);
}

export function ensureWorkspace(workspace: string): string {
  fs.mkdirSync(workspace, { recursive: true });
  return workspace;
}

/**
 * Resolves a user-supplied path inside a workspace and refuses escapes,
 * including symlink escapes.
 */
export function resolveInsideWorkspace(workspace: string, input = '.'): string {
  const root = path.resolve(workspace);
  // A missing root keeps the lexical fallback below (callers that create
  // the workspace do so first); an existing symlink or non-directory root
  // is never trusted as the containment anchor.
  try {
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new WorkspaceError(
        `Path "${input}" is outside the session workspace. Use paths relative to the workspace root.`,
        'PATH_OUTSIDE_WORKSPACE',
      );
    }
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
  }
  const target = path.resolve(root, input);
  const relative = path.relative(root, target);
  if (relative === '') return target;
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new WorkspaceError(
      `Path "${input}" is outside the session workspace. Use paths relative to the workspace root.`,
      'PATH_OUTSIDE_WORKSPACE',
    );
  }

  const realRoot = safeRealpath(root);
  let ancestor = target;
  while (!fs.existsSync(/*turbopackIgnore: true*/ ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const realAncestor = safeRealpath(ancestor);
  if (!isPathInsideOrEqual(realRoot, realAncestor)) {
    throw new WorkspaceError(
      `Path "${input}" resolves outside the session workspace through a symlink.`,
      'PATH_OUTSIDE_WORKSPACE',
    );
  }
  return target;
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function relativeToWorkspace(workspace: string, target: string): string {
  const relative = path.relative(path.resolve(workspace), path.resolve(target));
  return relative === '' ? '.' : relative;
}

export function isBinaryFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  const binaryExtensions = new Set([
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.bmp',
    '.ico',
    '.pdf',
    '.zip',
    '.gz',
    '.tgz',
    '.tar',
    '.woff',
    '.woff2',
    '.ttf',
    '.eot',
    '.mp3',
    '.mp4',
    '.wav',
    '.ogg',
    '.webm',
    '.wasm',
    '.node',
    '.lock',
  ]);
  if (binaryExtensions.has(ext)) return true;
  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(8000);
    const bytesRead = fs.readSync(fd, buffer, 0, 8000, 0);
    fs.closeSync(fd);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buffer[i] === 0) return true;
    }
  } catch {
    return true;
  }
  return false;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number | null;
}

export function listWorkspaceEntries(
  workspace: string,
  input = '.',
  options: { skipNoise?: boolean } = {},
): WorkspaceEntry[] {
  const target = resolveInsideWorkspace(workspace, input);
  if (!fs.existsSync(/*turbopackIgnore: true*/ target)) {
    throw new WorkspaceError(`"${input}" does not exist.`, 'PATH_NOT_FOUND');
  }
  const stat = fs.statSync(/*turbopackIgnore: true*/ target);
  if (!stat.isDirectory()) {
    throw new WorkspaceError(`"${input}" is not a directory.`, 'NOT_A_DIRECTORY');
  }
  const skipNoise = options.skipNoise ?? true;
  const noise = new Set(['node_modules', '.git', '.next', '.cache']);
  return fs
    .readdirSync(/*turbopackIgnore: true*/ target, { withFileTypes: true })
    .filter((entry) => !(skipNoise && noise.has(entry.name)))
    .map((entry) => {
      const fullPath = path.join(/*turbopackIgnore: true*/ target, entry.name);
      let size: number | null = null;
      try {
        size = fs.statSync(/*turbopackIgnore: true*/ fullPath).size;
      } catch {
        size = null;
      }
      return {
        name: entry.name,
        path: relativeToWorkspace(workspace, fullPath),
        type: entry.isDirectory() ? ('directory' as const) : ('file' as const),
        size,
      };
    })
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number | null;
  children?: WorkspaceTreeNode[];
}

export function buildWorkspaceTree(
  workspace: string,
  options: { maxDepth?: number; maxEntries?: number } = {},
): WorkspaceTreeNode {
  const maxDepth = options.maxDepth ?? 4;
  let count = 0;
  const walk = (dirPath: string, depth: number): WorkspaceTreeNode[] => {
    if (depth > maxDepth) return [];
    let entries: WorkspaceEntry[];
    try {
      entries = listWorkspaceEntries(workspace, dirPath);
    } catch {
      return [];
    }
    const nodes: WorkspaceTreeNode[] = [];
    for (const entry of entries) {
      if (count >= (options.maxEntries ?? 500)) break;
      count += 1;
      if (entry.type === 'directory' && depth < maxDepth) {
        nodes.push({
          ...entry,
          children: walk(path.join(workspace, entry.path), depth + 1),
        });
      } else {
        nodes.push(entry);
      }
    }
    return nodes;
  };

  return {
    name: 'workspace',
    path: '.',
    type: 'directory',
    size: null,
    children: walk(workspace, 1),
  };
}
