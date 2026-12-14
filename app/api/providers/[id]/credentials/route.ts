import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import { assertCredentialShape, summarizeCredentials } from '@/lib/providers/credentials';
import { getProviderPreset } from '@/lib/providers/registry';
import { ProviderError } from '@/lib/providers/types';
export const maxDuration = 300;

const schema = z.object({
  kind: z.enum(['api-key', 'oauth']),
  apiKey: z.string().min(8).optional(),
  accessToken: z.string().min(8).optional(),
  refreshToken: z.string().optional(),
  expiresAt: z.number().optional(),
  label: z.string().max(120).optional(),
  accountLabel: z.string().max(120).optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  if (!getProviderPreset(id)) return apiError('Unknown provider.', 404);
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(schema, body);
  if (!parsed.success) return apiError(parsed.error);

  try {
    const credential = assertCredentialShape({
      kind: parsed.data.kind,
      apiKey: parsed.data.apiKey,
      accessToken: parsed.data.accessToken,
      refreshToken: parsed.data.refreshToken,
      expiresAt: parsed.data.expiresAt,
      label: parsed.data.label,
      accountLabel: parsed.data.accountLabel,
    });
    const store = getStore();
    store.setProviderCredential(id, credential);
    const summary = summarizeCredentials(store).find((item) => item.providerId === id);
    return json({ ok: true, credential: summary });
  } catch (error) {
    if (error instanceof ProviderError) return apiError(error.message, 400);
    throw error;
  }
}

export async function DELETE(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  if (!getProviderPreset(id)) return apiError('Unknown provider.', 404);
  const deleted = getStore().deleteProviderCredential(id);
  return json({ ok: true, deleted });
}
