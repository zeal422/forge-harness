import { listProviderPresets } from './providers/registry';
import type { AppSettings, PermissionMode } from './types';

/**
 * Effective app defaults: stored Settings win, then the
 * FORGE_DEFAULT_PROVIDER environment fallback, then the first configured
 * provider (stored credential or env key, in preset order), then the
 * first catalog preset. Stored values pointing at a removed preset or
 * model fall back instead of persisting a default no session could
 * ever resolve.
 */
export interface EffectiveDefaults {
  providerId: string;
  model: string;
  permissionMode: PermissionMode;
}

export function resolveEffectiveDefaults(
  settings: AppSettings,
  envProviderId: string | undefined,
  options: { hosted?: boolean; configuredProviderIds?: readonly string[] } = {},
): EffectiveDefaults {
  const presets = listProviderPresets();
  const storedPreset = settings.defaultProviderId
    ? presets.find((preset) => preset.id === settings.defaultProviderId)
    : undefined;
  const envPreset = envProviderId
    ? presets.find((preset) => preset.id === envProviderId)
    : undefined;
  // Callers pass the store-aware configured list; without it, only the
  // env-key half is visible here. Credential-free presets have no env
  // keys, so they are not picked solely for needing no credential.
  const configured =
    options.configuredProviderIds ??
    presets
      .filter((preset) => preset.envKeys.some((key) => process.env[key]?.trim()))
      .map((preset) => preset.id);
  const firstConfigured = presets.find((preset) => configured.includes(preset.id));
  const preset = storedPreset ?? envPreset ?? firstConfigured ?? presets[0]!;
  // The stored model resolves against the effective preset, mirroring the
  // PATCH pair validation (which accepts a model for the effective provider
  // when no provider is stored): a model-only save under the environment
  // fallback must apply instead of being silently dropped here.
  const storedModelValid =
    settings.defaultModel !== null &&
    preset.models.some((model) => model.id === settings.defaultModel);
  return {
    providerId: preset.id,
    model: storedModelValid ? settings.defaultModel! : preset.defaultModel,
    // Hosted deployments are auto-only: reported settings must match the
    // mode a new session receives instead of advertising a stored mode the
    // run gate would refuse.
    permissionMode: options.hosted ? 'auto' : (settings.defaultPermissionMode ?? 'default'),
  };
}

export interface SessionCreateDefaultsInput {
  providerId?: string;
  model?: string;
  permissionMode?: PermissionMode;
}

/**
 * Defaults for a session created without some fields. Explicit fields win;
 * a bare provider switch lands on that provider's own default model, while
 * the stored default model applies only when the chosen provider is the
 * effective default provider, including when it comes from the environment
 * fallback rather than stored settings.
 */
export function resolveSessionCreateDefaults(
  settings: AppSettings,
  input: SessionCreateDefaultsInput,
  envProviderId: string | undefined,
  hosted: boolean,
  configuredProviderIds?: readonly string[],
): Required<SessionCreateDefaultsInput> {
  const effective = resolveEffectiveDefaults(settings, envProviderId, {
    hosted,
    configuredProviderIds,
  });
  const providerId = input.providerId ?? effective.providerId;
  let model: string;
  if (input.model !== undefined) {
    model = input.model;
  } else if (providerId === effective.providerId) {
    model = effective.model;
  } else {
    const preset = listProviderPresets().find((item) => item.id === providerId);
    model = preset?.defaultModel ?? effective.model;
  }
  return {
    providerId,
    model,
    permissionMode: hosted ? 'auto' : (input.permissionMode ?? effective.permissionMode),
  };
}
