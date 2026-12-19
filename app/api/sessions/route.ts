import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import { getProviderPreset } from '@/lib/providers/registry';
import { isVercelDeployment } from '@/lib/deploy-target';
import { fitSessionList, fitSessionResponse } from '@/lib/session-response';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
export const maxDuration = 300;

const createSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  model: z.string().min(1).max(120).optional(),
  providerId: z.string().min(1).max(60).optional(),
  permissionMode: z.enum(['auto', 'default', 'plan']).optional(),
  systemPrompt: z.string().max(20_000).nullable().optional(),
});

export async function GET() {
  const sessions = getStore().listSessions();
  return json({ sessions: fitSessionList(sessions, collectGuardedSecrets()) });
}

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(createSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  if (parsed.data.providerId && !getProviderPreset(parsed.data.providerId)) {
    return apiError('Unknown providerId.', 400);
  }
  // Vercel mode is auto-only: interactive approvals cannot be coordinated
  // across instances, so created sessions are coerced instead of refused.
  if (isVercelDeployment()) parsed.data.permissionMode = 'auto';
  const session = getStore().createSession(parsed.data);
  return json(fitSessionResponse(session, undefined, 0, collectGuardedSecrets()), { status: 201 });
}
