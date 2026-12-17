import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { isVercelDeployment } from '@/lib/deploy-target';
export const maxDuration = 300;

const schema = z.object({
  callId: z.string().min(1),
  answer: z.string().max(8_000),
});

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(schema, body);
  if (!parsed.success) return apiError(parsed.error);
  const ok = getRunRegistry().answerQuestion(parsed.data.callId, parsed.data.answer);
  if (!ok)
    return apiError(
      `No pending question matches this call.${isVercelDeployment() ? ' It may be pending on another instance.' : ''}`,
      404,
    );
  return json({ ok: true });
}
