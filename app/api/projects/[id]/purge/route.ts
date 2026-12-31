import { apiError, assertSameOrigin, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { isWorkspaceRunning } from '@/lib/agent/session-runner';

export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Permanently deletes the project and all of its sessions (records
 * only; folders and files on disk are never touched). Distinct from
 * DELETE /api/projects/:id, which only unregisters the project.
 */
export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const store = getStore();
  const project = store.getProject(id);
  if (!project) return apiError('Project not found.', 404);
  // Friendly early refusal; the repository rechecks run ownership
  // inside its transaction, which is the authoritative guard.
  if (isWorkspaceRunning(project.path)) {
    return apiError(
      'Stop active runs in this project before deleting it.',
      409,
      undefined,
      'project-workspace-busy',
    );
  }
  const result = store.purgeProject(id);
  if (result.status === 'not-found') return apiError('Project not found.', 404);
  if (result.status === 'busy') {
    return apiError(
      'Stop active runs in this project before deleting it.',
      409,
      undefined,
      'project-workspace-busy',
    );
  }
  return json({ ok: true, deletedSessionIds: result.deletedSessionIds });
}
