import { apiError, assertSameOrigin } from '@/lib/api';
import { compactSessionHistory } from '@/lib/agent/session-compact';
import { getBootId, isVercelDeployment } from '@/lib/deploy-target';

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = 'force-dynamic';
// Pin (not extend) the platform duration uniformly across API routes for grouping.
export const maxDuration = 300;

/** POST /api/sessions/:id/compact: summarize and drop older messages now. */
export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;

  const result = await compactSessionHistory({ sessionId: id });
  if (result.reason === 'missing-session') return apiError('Session not found.', 404);
  if (result.reason === 'error') {
    return apiError(result.error ?? 'Compaction failed.', 500);
  }
  // Running refusals return the result JSON like other refusals: the client
  // distinguishes the early no-history case from a transaction refusal by
  // the nullable budget fields.
  return Response.json(result, {
    headers: isVercelDeployment() ? { 'x-forge-boot-id': getBootId() } : undefined,
  });
}
