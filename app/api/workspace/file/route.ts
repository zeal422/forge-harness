import fs from 'node:fs';
import path from 'node:path';
import { apiError, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { languageForPath } from '@/lib/utils';
import { isPathInsideOrEqual, resolveInsideWorkspace } from '@/lib/workspace';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
export const maxDuration = 300;

const MAX_PREVIEW_BYTES = 2_000_000;
const BINARY_SNIFF_BYTES = 8000;
const BINARY_EXTENSIONS = new Set([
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

/**
 * Containment of the already-opened descriptor, never of the path: a
 * symlink swap after opening cannot redirect this read, because the
 * descriptor pins the inode that was inside the workspace at open time.
 * The proof is derived from the descriptor itself (its fd link names
 * that inode's path on Linux); when that proof is unavailable the read
 * is refused rather than falling back to a path-based check that a swap
 * could race. Internal symlinks still pass: the fd link resolves to the
 * real inside target.
 */
function openedFileInsideWorkspace(workspace: string, fd: number): boolean {
  const root = fs.realpathSync(path.resolve(workspace));
  try {
    const linkPath = fs.readlinkSync(`/proc/self/fd/${fd}`).replace(/ \(deleted\)$/, '');
    const portable = linkPath.startsWith('/') ? linkPath : path.resolve(workspace, linkPath);
    return isPathInsideOrEqual(root, portable);
  } catch {
    return false;
  }
}

/** Reads up to `maxBytes` from the descriptor, looping over short reads. */
function readUpTo(fd: number, maxBytes: number): Buffer {
  const buffer = Buffer.alloc(maxBytes);
  let offset = 0;
  while (offset < maxBytes) {
    const bytesRead = fs.readSync(fd, buffer, offset, maxBytes - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

/** Binary sniff on the opened descriptor (extension, then a NUL scan). */
function isBinaryFd(fd: number, target: string): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(target).toLowerCase())) return true;
  const sniff = readUpTo(fd, BINARY_SNIFF_BYTES);
  for (const byte of sniff) {
    if (byte === 0) return true;
  }
  return false;
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get('sessionId');
  const filePath = searchParams.get('path');
  if (!sessionId || !filePath) return apiError('sessionId and path are required.', 400);
  const session = getStore().getSession(sessionId);
  if (!session) return apiError('Session not found.', 404);

  let workspace: string;
  try {
    workspace = resolveWorkspaceForSession(getStore(), session);
  } catch (error) {
    return apiError(error instanceof Error ? error.message : 'Workspace unavailable.', 400);
  }
  let target: string;
  try {
    target = resolveInsideWorkspace(workspace, filePath);
  } catch (error) {
    return apiError(error instanceof Error ? error.message : 'Invalid path.', 400);
  }

  // Open first, then verify the descriptor: every check and byte below
  // comes from this handle, so no path-based check can be raced by a
  // symlink swap between validation and read.
  let fd: number;
  try {
    // O_NONBLOCK so opening a fifo/device swapped in at the path cannot
    // hang the handler; the fstat below rejects anything not a file.
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return apiError('File not found.', 404);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return apiError('Path is not a file.', 400);
    if (stat.size > MAX_PREVIEW_BYTES) return apiError('File is too large to preview.', 413);
    if (!openedFileInsideWorkspace(workspace, fd)) {
      return apiError('Path resolves outside the session workspace.', 400);
    }
    if (isBinaryFd(fd, target)) return apiError('Binary files cannot be previewed.', 415);

    // Bounded read from the opened descriptor: even if the file grows
    // after the size check, at most the preview cap enters memory.
    let content = readUpTo(fd, MAX_PREVIEW_BYTES).toString('utf8');
    const truncated = content.length > 200_000;
    if (truncated) content = `${content.slice(0, 200_000)}\n\n[preview truncated]`;
    return json({
      path: filePath,
      content,
      language: languageForPath(filePath),
      size: stat.size,
      truncated,
    });
  } finally {
    fs.closeSync(fd);
  }
}
