import { PROVIDER_PRESETS } from './presets';
import type { ProviderKind, ProviderPreset } from './types';

export { PROVIDER_PRESETS };

/**
 * Anthropic publishes a hosted OAuth flow for Claude subscriptions, but its
 * terms restrict OAuth tokens to first-party clients. Forge therefore ships
 * the flow mechanics and only enables them when the operator supplies their
 * own registered client id.
 */
const ANTHROPIC_OAUTH = {
  authorizeUrl: 'https://claude.ai/oauth/authorize',
  tokenUrl: 'https://console.anthropic.com/v1/oauth/token',
  scope: 'org:create_api_key user:profile user:inference',
  clientIdEnv: 'FORGE_ANTHROPIC_OAUTH_CLIENT_ID',
  clientSecretEnv: 'FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET',
  extraAuthorizeParams: { code: 'true' },
  notes:
    'Anthropic restricts OAuth tokens to first-party clients; enable only with your own registered client id.',
};

function applyOverrides(preset: ProviderPreset): ProviderPreset {
  let next = preset;
  if (next.id === 'anthropic') {
    next = { ...next, oauth: ANTHROPIC_OAUTH };
  }
  // Any preset can be redirected to a proxy or a regional endpoint, e.g.
  // FORGE_QWEN_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1
  // Trailing slashes are stripped because the client appends `/chat/completions`.
  const override = process.env[`FORGE_${next.id.toUpperCase()}_BASE_URL`]
    ?.trim()
    .replace(/\/+$/, '');
  if (override) {
    next = { ...next, baseUrl: override };
  }
  return next;
}

const PRESET_MAP = new Map<string, ProviderPreset>(
  PROVIDER_PRESETS.map((preset) => [preset.id, applyOverrides(preset)]),
);

export function listProviderPresets(): ProviderPreset[] {
  return [...PRESET_MAP.values()];
}

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return PRESET_MAP.get(id);
}

export function requireProviderPreset(id: string): ProviderPreset {
  const preset = PRESET_MAP.get(id);
  if (!preset) {
    throw new Error(`Unknown provider: ${id}`);
  }
  return preset;
}

export function providerKind(id: string): ProviderKind | undefined {
  return PRESET_MAP.get(id)?.kind;
}
