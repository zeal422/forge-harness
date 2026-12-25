import { listProviderPresets } from './registry';
import type { ProviderPreset } from './types';

export interface ProviderIssue {
  providerId: string;
  message: string;
}

/**
 * Checks the static provider catalog for copy/paste rot: duplicate ids or
 * env vars, models that do not include the default, OAuth flags without a
 * flow, and malformed endpoints. The contract test runs this in CI; the
 * runtime never depends on it.
 */
export function validateProviderPresets(
  presets: ProviderPreset[] = listProviderPresets(),
): ProviderIssue[] {
  const issues: ProviderIssue[] = [];
  const ids = new Set<string>();
  const envOwners = new Map<string, string>();

  const fail = (providerId: string, message: string): void => {
    issues.push({ providerId, message });
  };

  for (const preset of presets) {
    const id = preset.id;
    if (!/^[a-z0-9-]+$/.test(id)) fail(id, 'id must be lowercase kebab-case');
    if (ids.has(id)) fail(id, 'duplicate provider id');
    ids.add(id);

    if (!preset.label.trim()) fail(id, 'label is empty');
    if (!preset.docsUrl.startsWith('https://')) fail(id, 'docsUrl must use https');
    if (!preset.baseUrl.trim()) {
      fail(id, 'baseUrl is empty');
    }
    if (preset.baseUrl.endsWith('/')) fail(id, 'baseUrl must not end with a slash');
    try {
      const parsed = new URL(preset.baseUrl);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        !parsed.hostname ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        // Empty query/fragment delimiters serialize in href even though
        // search/hash are empty; encoded %3F and %23 stay percent-encoded.
        parsed.href.includes('?') ||
        parsed.href.includes('#')
      ) {
        fail(id, 'baseUrl must be a valid http(s) URL');
      }
    } catch {
      fail(id, 'baseUrl must be a valid http(s) URL');
    }

    if (preset.models.length === 0) {
      fail(id, 'has no models');
    } else {
      const modelIds = new Set<string>();
      for (const model of preset.models) {
        if (!model.id.trim()) fail(id, 'has an empty model id');
        if (modelIds.has(model.id)) fail(id, `duplicate model id ${model.id}`);
        modelIds.add(model.id);
      }
      if (!modelIds.has(preset.defaultModel)) {
        fail(id, `defaultModel ${preset.defaultModel} is not in models`);
      }
    }

    if (preset.requiresAuth && preset.envKeys.length === 0 && !preset.oauth) {
      fail(id, 'requires auth but has no env key or OAuth flow');
    }
    if (preset.authMethods.includes('oauth') && !preset.oauth) {
      fail(id, 'advertises OAuth without an OAuth preset');
    }
    if (preset.oauth) {
      if (!preset.oauth.authorizeUrl.startsWith('https://')) {
        fail(id, 'OAuth authorizeUrl must use https');
      }
      if (!preset.oauth.tokenUrl.startsWith('https://')) {
        fail(id, 'OAuth tokenUrl must use https');
      }
      if (!preset.oauth.clientIdEnv.trim()) fail(id, 'OAuth clientIdEnv is empty');
    }

    for (const envKey of preset.envKeys) {
      const key = envKey.trim();
      if (!key) {
        fail(id, 'has an empty env key');
        continue;
      }
      const owner = envOwners.get(key);
      if (owner) fail(id, `env key ${key} is already used by ${owner}`);
      envOwners.set(key, id);
    }
  }

  return issues;
}

/** Throws when the catalog is invalid; used by tests and release checks. */
export function assertProviderPresets(presets: ProviderPreset[] = listProviderPresets()): void {
  const issues = validateProviderPresets(presets);
  if (issues.length > 0) {
    throw new Error(
      `Invalid provider catalog:\n${issues.map((issue) => `- ${issue.providerId}: ${issue.message}`).join('\n')}`,
    );
  }
}
