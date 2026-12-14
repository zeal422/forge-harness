import { apiError, json, requestOrigin } from '@/lib/api';
import { createAuthorizeStart, isOAuthConfigured } from '@/lib/providers/oauth';
import { getProviderPreset } from '@/lib/providers/registry';
import { ProviderError } from '@/lib/providers/types';
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const preset = getProviderPreset(id);
  if (!preset) return apiError('Unknown provider.', 404);
  if (!preset.oauth || !isOAuthConfigured(preset)) {
    return apiError('OAuth is not configured for this provider.', 400);
  }
  try {
    const start = createAuthorizeStart(id, requestOrigin(req));
    return json(start);
  } catch (error) {
    if (error instanceof ProviderError) return apiError(error.message, 400);
    throw error;
  }
}
