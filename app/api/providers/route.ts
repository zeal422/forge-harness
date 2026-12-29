import { json, requestOrigin } from '@/lib/api';
import { getStore } from '@/lib/db';
import { summarizeCredentials } from '@/lib/providers/credentials';
import { listProviderPresets } from '@/lib/providers/registry';
import { isOAuthAvailable } from '@/lib/providers/oauth';
export const maxDuration = 300;

export async function GET(req?: Request) {
  const store = getStore();
  const summaries = summarizeCredentials(store);
  const providers = listProviderPresets().map((preset) => {
    const credential = summaries.find((summary) => summary.providerId === preset.id)!;
    return {
      id: preset.id,
      label: preset.label,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      docsUrl: preset.docsUrl,
      models: preset.models,
      defaultModel: preset.defaultModel,
      authMethods: preset.authMethods,
      requiresAuth: preset.requiresAuth,
      oauthAvailable: preset.oauth
        ? isOAuthAvailable(preset, req ? requestOrigin(req) : undefined)
        : false,
      oauthNotes: preset.oauth?.notes,
      credential,
    };
  });
  return json({ providers });
}
