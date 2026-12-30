import { json, requestOrigin } from '@/lib/api';
import { getStore } from '@/lib/db';
import { listConfiguredProviderIds } from '@/lib/providers/credentials';
import { listProviderPresets } from '@/lib/providers/registry';
import { isOAuthAvailable } from '@/lib/providers/oauth';
import { resolveWorkspacesRoot } from '@/lib/workspace';
import { MAX_MESSAGE_BODY_BYTES } from '@/lib/agent/images';
import { effectiveBodyLimit, isVercelDeployment } from '@/lib/deploy-target';
import { resolveEffectiveDefaults } from '@/lib/app-settings';
import type { AuthMethod } from '@/lib/providers/types';
import packageJson from '@/package.json';
export const maxDuration = 300;

export interface ConfigProvider {
  id: string;
  label: string;
  models: Array<{ id: string; label: string }>;
  defaultModel: string;
  authMethods: AuthMethod[];
  requiresAuth: boolean;
  configured: boolean;
  oauthAvailable: boolean;
  oauthNotes?: string;
}

export async function GET(req?: Request) {
  // Configured ids are resolved once: the per-provider flags below, the
  // effective-defaults fallback, and llmConfigured must all agree.
  const store = getStore();
  const configuredIds = listConfiguredProviderIds(store);
  const configuredSet = new Set(configuredIds);
  const providers: ConfigProvider[] = listProviderPresets().map((preset) => ({
    id: preset.id,
    label: preset.label,
    models: preset.models,
    defaultModel: preset.defaultModel,
    authMethods: preset.authMethods,
    requiresAuth: preset.requiresAuth,
    configured: configuredSet.has(preset.id),
    oauthAvailable: preset.oauth
      ? isOAuthAvailable(preset, req ? requestOrigin(req) : undefined)
      : false,
    oauthNotes: preset.oauth?.notes,
  }));
  // Stored Settings defaults win over the FORGE_DEFAULT_PROVIDER env
  // fallback, then the first configured provider, then the catalog
  // default (see lib/app-settings).
  const effective = resolveEffectiveDefaults(
    store.getAppSettings(),
    process.env.FORGE_DEFAULT_PROVIDER,
    {
      hosted: isVercelDeployment(),
      configuredProviderIds: configuredIds,
    },
  );
  const fallback =
    providers.find((provider) => provider.id === effective.providerId) ?? providers[0]!;

  return json({
    providers,
    defaultProvider: fallback.id,
    models: fallback.models.map((model) => model.id),
    defaultModel: effective.model,
    defaultPermissionMode: effective.permissionMode,
    deployTarget: isVercelDeployment() ? 'vercel' : 'local',
    projectsEnabled: !isVercelDeployment(),
    permissionModes: isVercelDeployment() ? ['auto'] : ['auto', 'default', 'plan'],
    workspaceRoot: resolveWorkspacesRoot(),
    llmConfigured: configuredIds.length > 0,
    thinking: process.env.HARNESS_THINKING === 'enabled',
    version: process.env.npm_package_version ?? packageJson.version,
    messageBodyLimitBytes: effectiveBodyLimit(MAX_MESSAGE_BODY_BYTES),
    importBodyLimitBytes: effectiveBodyLimit(32 * 1024 * 1024),
  });
}
