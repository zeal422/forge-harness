import { apiError, assertSameOrigin, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { testProviderConnection } from '@/lib/providers/credentials';
import { getProviderPreset } from '@/lib/providers/registry';
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  if (!getProviderPreset(id)) return apiError('Unknown provider.', 404);
  const result = await testProviderConnection(getStore(), id);
  return json(result, { status: result.ok ? 200 : 502 });
}
