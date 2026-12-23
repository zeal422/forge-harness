import fs from 'node:fs';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import {
  abortSessionRun,
  getPendingInteractions,
  isSessionRunning,
  reconcileStaleSessionRun,
} from '@/lib/agent/session-runner';
import { getProviderPreset } from '@/lib/providers/registry';
import { managedWorkspacePath } from '@/lib/workspace';
import { isDeletableScratchWorkspace, isManagedWorkspaceReferenced } from '@/lib/session-workspace';
import { fitSessionResponse } from '@/lib/session-response';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { isVercelDeployment } from '@/lib/deploy-target';
export const maxDuration = 300;

const updateSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  model: z.string().min(1).max(120).optional(),
  providerId: z.string().min(1).max(60).optional(),
  permissionMode: z.enum(['auto', 'default', 'plan']).optional(),
  systemPrompt: z.string().max(20_000).nullable().optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const session = getStore().getSession(id);
  if (!session) return apiError('Session not found', 404);
  // Reconcile a persisted `running` no local run owns (e.g. the process
  // that claimed it died): polling clients must converge, not wait forever.
  const current = reconcileStaleSessionRun(session)
    ? session
    : (getStore().getSession(id) ?? session);
  // Pending approvals/questions survive page reloads in the registry; expose
  // them here so a client that re-opened a running session can still act.
  // One snapshot feeds both pending listings and session serialization
  // so the whole response masks with a consistent secret set.
  const secrets = collectGuardedSecrets();
  const pending = getPendingInteractions(id, secrets);
  return json(fitSessionResponse(current, pending, 0, secrets));
}

export async function PATCH(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(updateSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  if (parsed.data.providerId && !getProviderPreset(parsed.data.providerId)) {
    return apiError('Unknown providerId.', 400);
  }
  // Original-field active-run guard, checked before Vercel coercion can
  // insert an `auto` the caller never supplied: explicit mode PATCHes
  // during a run are rejected in this process's registry, while
  // title/model/provider/prompt-only PATCHes proceed on every deployment.
  const permissionModeSupplied = parsed.data.permissionMode !== undefined;
  if (permissionModeSupplied && isSessionRunning(id)) {
    return apiError('Permission mode cannot be changed while a run is active.', 409);
  }
  // Vercel mode is auto-only: a PATCH must not persist a mode the run-start
  // gate will then refuse on the next send.
  if (isVercelDeployment()) parsed.data.permissionMode = 'auto';
  const session = getStore().updateSession(id, parsed.data);
  if (!session) return apiError('Session not found', 404);
  return json(fitSessionResponse(session, undefined, 0, collectGuardedSecrets()));
}

export async function DELETE(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  abortSessionRun(id);
  // Abort only flags the run; give the loop a moment to unwind so in-flight
  // tools cannot recreate files inside a workspace we are about to remove.
  for (let waited = 0; waited < 30; waited += 1) {
    if (!isSessionRunning(id)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Guarded delete: never remove the row or workspace under a run that
  // has not terminated on this instance (local registry, or a fresh
  // persisted running claim reconciled through the Vercel age rule).
  if (isSessionRunning(id)) {
    return apiError('The session run is still stopping. Try again after it finishes.', 409);
  }
  const observed = getStore().getSession(id);
  if (!observed) return apiError('Session not found', 404);
  if (reconcileStaleSessionRun(observed)) {
    return apiError('The session run is still stopping. Try again after it finishes.', 409);
  }
  const deleted = getStore().deleteSession(id);
  if (!deleted) return apiError('Session not found', 404);
  // Only a Forge-managed scratch directory is removed, and only when no
  // project or other session still references that folder. Project sessions
  // (attached, or detached by unregistering with a folder snapshot) keep
  // every file on disk: the folder is the user's, never the session's. A
  // registered project whose folder is this scratch directory keeps it too.
  const managed = managedWorkspacePath(id);
  if (
    isDeletableScratchWorkspace(observed, managed) &&
    !isManagedWorkspaceReferenced(getStore(), managed, id)
  ) {
    try {
      const stat = fs.lstatSync(managed);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        fs.rmSync(managed, { recursive: true, force: true });
      }
    } catch {
      // The scratch directory is already gone; deleting the session stands.
    }
  }
  return json({ ok: true });
}
