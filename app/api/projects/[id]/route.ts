import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import { isVercelDeployment } from '@/lib/deploy-target';
import { canonicalizeProjectFolder } from '@/lib/project-folders';
import { isWorkspaceRunning } from '@/lib/agent/session-runner';
import { WorkspaceError } from '@/lib/workspace';
import type { UpdateProjectInput } from '@/lib/db/types';
export const maxDuration = 300;

const patchSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  path: z.string().min(1).max(4096).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: Request, context: RouteContext) {
  const { id } = await context.params;
  const project = getStore().getProject(id);
  if (!project) return apiError('Project not found.', 404);
  return json({ project });
}

export async function PATCH(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(patchSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  if (Object.keys(parsed.data).length === 0) {
    return apiError('No project changes supplied.', 400);
  }
  const store = getStore();
  const current = store.getProject(id);
  if (!current) return apiError('Project not found.', 404);

  const update: UpdateProjectInput = {};
  if (parsed.data.name !== undefined) update.name = parsed.data.name;
  if (parsed.data.pinned !== undefined) update.pinned = parsed.data.pinned;
  if (parsed.data.archived !== undefined) update.archived = parsed.data.archived;
  if (parsed.data.path !== undefined) {
    if (isVercelDeployment()) {
      return apiError(
        'Changing a project folder is unavailable on Vercel deployments.',
        403,
        undefined,
        'projects-unavailable',
      );
    }
    let canonical: string;
    try {
      canonical = canonicalizeProjectFolder(parsed.data.path);
    } catch (error) {
      if (error instanceof WorkspaceError)
        return apiError(error.message, 400, undefined, error.code);
      throw error;
    }
    const clash = store.getProjectByPath(canonical);
    if (clash && clash.id !== id) {
      return apiError('Another project already uses that folder.', 409);
    }
    // Attached runs captured the old folder at run start. A move would make
    // the registry and every new workspace resolution disagree mid-run, so
    // refuse until the affected runs finish; non-path updates stay allowed.
    if (canonical !== current.path && isWorkspaceRunning(current.path)) {
      return apiError(
        'Stop active runs in this folder before changing the project folder.',
        409,
        undefined,
        'project-workspace-busy',
      );
    }
    update.path = canonical;
  }
  let project: ReturnType<typeof store.updateProject>;
  try {
    project = store.updateProject(id, update);
  } catch (error) {
    // Only the unique project path conflict is a 409. Other storage errors
    // propagate as server errors instead of misreporting a folder clash.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('UNIQUE constraint failed') && message.includes('path')) {
      return apiError('Another project already uses that folder.', 409);
    }
    throw error;
  }
  if (!project) return apiError('Project not found.', 404);
  return json({ project });
}

/** Unregisters the project. No file on disk is deleted or moved. */
export async function DELETE(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const removed = getStore().deleteProject(id);
  if (!removed) return apiError('Project not found.', 404);
  return json({ ok: true });
}
