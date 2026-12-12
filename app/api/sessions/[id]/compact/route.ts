import { apiError, assertSameOrigin } from '@/lib/api';
import { compactSessionHistory } from '@/lib/agent/session-compact';

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = 'force-dynamic';

/** POST /api/sessions/:id/compact: summarize and drop older messages now. */
export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;

  const result = await compactSessionHistory({ sessionId: id });
  if (result.reason === 'missing-session') return apiError('Session not found.', 404);
  if (result.reason === 'running') {
    return apiError('This session has an active run. Abort it before compacting.', 409);
  }
  if (result.reason === 'error') {
    return apiError(result.error ?? 'Compaction failed.', 500);
  }
  return Response.json(result);
}
