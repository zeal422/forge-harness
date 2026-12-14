import { json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { isAnyProviderConfigured } from '@/lib/providers/credentials';
import { listProviderPresets } from '@/lib/providers/registry';
import { isOAuthConfigured } from '@/lib/providers/oauth';
import { resolveWorkspacesRoot } from '@/lib/workspace';
import { MAX_MESSAGE_BODY_BYTES } from '@/lib/agent/images';
import { effectiveBodyLimit, isVercelDeployment } from '@/lib/deploy-target';
import type { AuthMethod } from '@/lib/providers/types';
export const maxDuration = 300;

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
    permissionModes: isVercelDeployment() ? ['auto'] : ['auto', 'default', 'plan'],
    workspaceRoot: resolveWorkspacesRoot(),
    llmConfigured: isAnyProviderConfigured(getStore()),
    thinking: process.env.HARNESS_THINKING === 'enabled',
    version: process.env.npm_package_version ?? '1.0.0',
    messageBodyLimitBytes: effectiveBodyLimit(MAX_MESSAGE_BODY_BYTES),
    importBodyLimitBytes: effectiveBodyLimit(32 * 1024 * 1024),
  });
}
