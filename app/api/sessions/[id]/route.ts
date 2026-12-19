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
import { resolveWorkspacesRoot } from '@/lib/workspace';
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
  const deleted = getStore().deleteSession(id);
  if (!deleted) return apiError('Session not found', 404);
  const workspace = `${resolveWorkspacesRoot()}/${id}`;
  fs.rmSync(workspace, { recursive: true, force: true });
  return json({ ok: true });
}
