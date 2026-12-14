import fs from 'node:fs';
import path from 'node:path';
import { apiError, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { languageForPath } from '@/lib/utils';
import { getWorkspacePath, isBinaryFile, resolveInsideWorkspace } from '@/lib/workspace';
export const maxDuration = 300;

/** Re-resolves through symlinks and refuses escapes at read time. */
function assertStillInsideWorkspace(workspace: string, target: string): void {
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch {
    throw new Error('File not found.');
  }
  const root = fs.realpathSync(path.resolve(workspace));
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
    throw new Error('Path resolves outside the session workspace.');
  }
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get('sessionId');
  const filePath = searchParams.get('path');
  if (!sessionId || !filePath) return apiError('sessionId and path are required.', 400);
  const session = getStore().getSession(sessionId);
  if (!session) return apiError('Session not found.', 404);

  const workspace = getWorkspacePath(sessionId);
  let target: string;
  try {
    target = resolveInsideWorkspace(workspace, filePath);
  } catch (error) {
    return apiError(error instanceof Error ? error.message : 'Invalid path.', 400);
  }
  if (!fs.existsSync(target)) return apiError('File not found.', 404);
  const stat = fs.statSync(target);
  if (!stat.isFile()) return apiError('Path is not a file.', 400);
  if (stat.size > 2_000_000) return apiError('File is too large to preview.', 413);
  try {
    // A symlink swap between resolve and read must not turn the preview
    // endpoint into an arbitrary-file read; re-check containment on the
    // fully resolved path immediately before touching it.
    assertStillInsideWorkspace(workspace, target);
  } catch (error) {
    return apiError(error instanceof Error ? error.message : 'Invalid path.', 400);
  }
  if (isBinaryFile(target)) return apiError('Binary files cannot be previewed.', 415);

  let content = fs.readFileSync(target, 'utf8');
  const truncated = content.length > 200_000;
  if (truncated) content = `${content.slice(0, 200_000)}\n\n[preview truncated]`;
  return json({
    path: filePath,
    content,
    language: languageForPath(filePath),
    size: stat.size,
    truncated,
  });
}
