import { apiError, assertSameOrigin, json } from '@/lib/api';
import { abortSessionRun, isSessionRunning } from '@/lib/agent/session-runner';
import { getStore } from '@/lib/db';
import { isVercelDeployment } from '@/lib/deploy-target';
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const session = getStore().getSession(id);
  if (!session) return apiError('Session not found.', 404);
  if (!isSessionRunning(id))
    return apiError(
      `No active run for this session.${isVercelDeployment() ? ' It may be running on another instance.' : ''}`,
      409,
    );
  abortSessionRun(id);
  return json({ ok: true });
}
