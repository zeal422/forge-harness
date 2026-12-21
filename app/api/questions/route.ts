import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { isVercelDeployment } from '@/lib/deploy-target';
export const maxDuration = 300;

// `answer` carries only the transport max: validity depends on pending
// state, and the registry enforces the 8,000 literal limit contextually
// after ID lookup. `optionId` passes through unknown so malformed IDs
// fall back literally instead of failing validation.
const schema = z.object({
  sessionId: z.string().min(1),
  callId: z.string().min(1),
  interactionId: z.string().min(1),
  answer: z.string().max(100_000),
  optionId: z.unknown().optional(),
});

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(schema, body);
  if (!parsed.success) return apiError(parsed.error);
  const result = getRunRegistry().answerQuestion(
    parsed.data.sessionId,
    parsed.data.callId,
    parsed.data.interactionId,
    parsed.data.answer,
    parsed.data.optionId,
    collectGuardedSecrets(),
  );
  if (result === 'answer-too-long')
    return apiError(
      'Answer exceeds the 8,000-character limit. Choose an option or shorten your answer and try again.',
      400,
    );
  if (result === 'not-found')
    return apiError(
      `No pending question matches this call.${isVercelDeployment() ? ' It may be pending on another instance.' : ''}`,
      404,
      undefined,
      isVercelDeployment() ? 'interaction-instance-ambiguous' : 'interaction-not-found',
    );
  return json({ ok: true });
}
