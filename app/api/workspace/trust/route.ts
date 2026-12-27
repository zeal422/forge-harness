import path from 'node:path';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import { canonicalPathOrNull, WorkspaceError } from '@/lib/workspace';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
export const maxDuration = 300;

const postSchema = z.strictObject({
  sessionId: z.string().min(1),
  trusted: z.boolean(),
  // The workspace the client displayed when it decided to toggle. Trust is
  // bound to that folder: if the session's workspace has since moved, the
  // client must reload instead of toggling whichever folder is current.
  workspace: z.string().min(1).max(4096),
});

function workspaceForSession(sessionId: string): string | Response {
  const store = getStore();
  const session = store.getSession(sessionId);
  if (!session) return apiError('Session not found.', 404);
  try {
    return resolveWorkspaceForSession(store, session);
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'WORKSPACE_CHANGED') {
      return workspaceChanged();
    }
    return apiError(error instanceof Error ? error.message : 'Workspace unavailable.', 400);
  }
}

function workspaceChanged(): Response {
  return apiError(
    'This session workspace changed since it was loaded; reload before changing trust.',
    409,
    undefined,
    'workspace-changed',
  );
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get('sessionId');
  if (!sessionId) return apiError('sessionId is required.', 400);
  const workspace = workspaceForSession(sessionId);
  if (workspace instanceof Response) return workspace;
  const canonical = canonicalPathOrNull(workspace);
  if (canonical === null) return workspaceChanged();
  return json({ trusted: getStore().isWorkspaceTrustedKey(canonical), workspace });
}

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(postSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  const store = getStore();
  const session = store.getSession(parsed.data.sessionId);
  if (!session) return apiError('Session not found.', 404);
  let current: string;
  try {
    current = resolveWorkspaceForSession(store, session);
  } catch {
    // A folder replaced by a symlink (or gone missing) since load is a
    // changed workspace, not a bad request: refuse to write anything.
    return workspaceChanged();
  }
  // Canonical identity must still be the resolved folder itself, and the
  // displayed workspace must match it lexically. Realpath-ing the client
  // string could redirect the comparison through a planted symlink, so
  // only the server-resolved side is canonicalized.
  const resolved = path.resolve(current);
  const canonical = canonicalPathOrNull(current);
  if (
    canonical === null ||
    canonical !== resolved ||
    path.resolve(parsed.data.workspace) !== canonical
  ) {
    return workspaceChanged();
  }
  // An aborted request must not commit: its client already revalidates
  // against the server, and a late write would silently win that race.
  if (req.signal.aborted) {
    return apiError('Request aborted before the trust decision was saved.', 499);
  }
  // Exact-key write: the validated key is used as-is, with no second
  // resolution that a swapped symlink could retarget to the replacement.
  store.setWorkspaceTrustKey(canonical, parsed.data.trusted);
  return json({ trusted: parsed.data.trusted });
}
