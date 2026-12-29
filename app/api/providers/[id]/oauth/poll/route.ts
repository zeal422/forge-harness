import { apiError, assertSameOrigin, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { pollCopilotDeviceFlow } from '@/lib/providers/oauth';
import { getProviderPreset } from '@/lib/providers/registry';
import { ProviderError } from '@/lib/providers/types';
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

// Device-flow polling mutates pending state (interval updates, credential
// storage), so it sits behind the same-origin guard like every other
// mutating route.
export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const preset = getProviderPreset(id);
  if (!preset) return apiError('Unknown provider.', 404);
  if (preset.oauth?.flow !== 'device') {
    return apiError('This provider does not use the device flow.', 400);
  }
  const body = (await req.json().catch(() => null)) as { state?: unknown } | null;
  const state = typeof body?.state === 'string' ? body.state : '';
  if (!state) return apiError('Missing OAuth state.', 400);
  try {
    const result = await pollCopilotDeviceFlow(id, state, getStore());
    return json(result);
  } catch (error) {
    if (error instanceof ProviderError) {
      return apiError(error.message, error.code === 'OAUTH_EXCHANGE_FAILED' ? 502 : 400);
    }
    throw error;
  }
}
