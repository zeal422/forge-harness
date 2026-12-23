import { listProviderPresets } from './providers/registry';
import type { AppSettings, PermissionMode } from './types';

/**
 * Effective app defaults: stored Settings win, then the
 * FORGE_DEFAULT_PROVIDER environment fallback, then the preset catalog.
 * Stored values pointing at a removed preset or model fall back instead of
 * persisting a default no session could ever resolve.
 */
export interface EffectiveDefaults {
  providerId: string;
  model: string;
  permissionMode: PermissionMode;
}

export function resolveEffectiveDefaults(
  settings: AppSettings,
  envProviderId: string | undefined,
  options: { hosted?: boolean } = {},
): EffectiveDefaults {
  const presets = listProviderPresets();
  const storedPreset = settings.defaultProviderId
    ? presets.find((preset) => preset.id === settings.defaultProviderId)
    : undefined;
  const envPreset = envProviderId
    ? presets.find((preset) => preset.id === envProviderId)
    : undefined;
  const zaiPreset = presets.find((preset) => preset.id === 'zai');
  const preset = storedPreset ?? envPreset ?? zaiPreset ?? presets[0]!;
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
): Required<SessionCreateDefaultsInput> {
  const effective = resolveEffectiveDefaults(settings, envProviderId, { hosted });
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
