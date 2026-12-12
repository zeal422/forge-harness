import { json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { isAnyProviderConfigured } from '@/lib/providers/credentials';
import { listProviderPresets } from '@/lib/providers/registry';
import { isOAuthConfigured } from '@/lib/providers/oauth';
import { resolveWorkspacesRoot } from '@/lib/workspace';
import type { AuthMethod } from '@/lib/providers/types';

export interface ConfigProvider {
  id: string;
  label: string;
  models: Array<{ id: string; label: string }>;
  defaultModel: string;
  authMethods: AuthMethod[];
  requiresAuth: boolean;
  oauthAvailable: boolean;
  oauthNotes?: string;
}

export async function GET() {
  const providers: ConfigProvider[] = listProviderPresets().map((preset) => ({
    id: preset.id,
    label: preset.label,
    models: preset.models,
    defaultModel: preset.defaultModel,
    authMethods: preset.authMethods,
    requiresAuth: preset.requiresAuth,
    oauthAvailable: preset.oauth ? isOAuthConfigured(preset) : false,
    oauthNotes: preset.oauth?.notes,
  }));
  const defaultProvider = process.env.FORGE_DEFAULT_PROVIDER ?? 'zai';
  const fallback = providers.find((provider) => provider.id === defaultProvider) ?? providers[0]!;

  return json({
    providers,
    defaultProvider: fallback.id,
    models: fallback.models.map((model) => model.id),
    defaultModel: fallback.defaultModel,
    permissionModes: ['auto', 'default', 'plan'],
    workspaceRoot: resolveWorkspacesRoot(),
    llmConfigured: isAnyProviderConfigured(getStore()),
    thinking: process.env.HARNESS_THINKING === 'enabled',
    version: process.env.npm_package_version ?? '1.0.0',
  });
}
