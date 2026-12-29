import { getStore } from '@/lib/db';
import { requestOrigin } from '@/lib/api';
import { renderOAuthCallback } from '@/lib/providers/oauth-callback-html';
import { exchangeOAuthCode } from '@/lib/providers/oauth';
import { getProviderPreset } from '@/lib/providers/registry';
import { ProviderError, type ProviderCredentialSummary } from '@/lib/providers/types';
import { summarizeCredentials } from '@/lib/providers/credentials';
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

export function renderCallback(
  providerId: string,
  ok: boolean,
  message: string,
  targetOrigin?: string,
): Response {
  return renderOAuthCallback(providerId, ok, message, targetOrigin);
}

export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const preset = getProviderPreset(id);
  if (!preset) return renderCallback(id, false, 'Unknown provider.');
  const url = new URL(req.url);
  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (error) {
    return renderCallback(id, false, `Authorization failed: ${error}`);
  }
  if (!code || !state) {
    return renderCallback(id, false, 'Missing authorization code or state.');
  }
  try {
    const credential = await exchangeOAuthCode(
      id,
      { code, state: state ?? undefined },
      getStore(),
      requestOrigin(req),
    );
    const store = getStore();
    store.setProviderCredential(id, credential);
    const summary = summarizeCredentials(store).find((item) => item.providerId === id) as
      ProviderCredentialSummary | undefined;
    return renderCallback(
      id,
      true,
      summary?.preview ? `Connected (${summary.preview}).` : 'Connected.',
    );
  } catch (caught) {
    const message =
      caught instanceof ProviderError
        ? caught.message
        : caught instanceof Error
          ? caught.message
          : 'OAuth callback failed.';
    return renderCallback(id, false, message);
  }
}
