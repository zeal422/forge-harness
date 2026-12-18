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

export function getWorkspacePath(sessionId: string): string {
  // Session ids become directory names; anything with separators or `..`
  // would escape the workspaces root, so reject it before joining.
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new WorkspaceError(
      `Invalid session id "${sessionId}". Session ids may contain letters, digits, dots, dashes and underscores only.`,
      'INVALID_SESSION_ID',
    );
  }
  const root = resolveWorkspacesRoot();
  const workspace = path.join(root, sessionId); /*turbopackIgnore: true*/
  fs.mkdirSync(workspace, { recursive: true });
  if (!isRealWorkspaceRoot(workspace)) {
    throw new WorkspaceError(
      `Workspace "${sessionId}" is not a real directory; refusing a symlinked workspace root.`,
      'WORKSPACE_ROOT_UNTRUSTED',
    );
  }
  return workspace;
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
  if (realAncestor !== realRoot && !realAncestor.startsWith(`${realRoot}${path.sep}`)) {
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
