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
  const envOwners = new Map<string, { owner: string; group: string | undefined }>();

  const fail = (providerId: string, message: string): void => {
    issues.push({ providerId, message });
  };

  // A bare https:// prefix passes strings like "https://" and "https://?x"
  // that new URL rejects, so docs and OAuth endpoints need a real parse
  // with an https protocol and a nonempty hostname.
  const isValidHttpsUrl = (value: string): boolean => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' && Boolean(parsed.hostname);
    } catch {
      return false;
    }
  };

  for (const preset of presets) {
    const id = preset.id;
    if (!/^[a-z0-9-]+$/.test(id)) fail(id, 'id must be lowercase kebab-case');
    if (ids.has(id)) fail(id, 'duplicate provider id');
    ids.add(id);

    if (!preset.label.trim()) fail(id, 'label is empty');
    if (!isValidHttpsUrl(preset.docsUrl)) fail(id, 'docsUrl must be a valid https URL');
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
        // Model ids go to provider APIs verbatim, so padding is an error
        // here rather than something to trim into a false duplicate.
        else if (model.id !== model.id.trim()) {
          fail(id, `model id ${JSON.stringify(model.id)} has leading or trailing whitespace`);
        }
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
    if (preset.oauth && !preset.authMethods.includes('oauth')) {
      fail(id, 'has an OAuth flow but does not advertise oauth');
    }
    if (preset.oauth) {
      const oauth = preset.oauth;
      const flow = oauth.flow ?? 'redirect';
      if (flow === 'redirect') {
        if (!oauth.authorizeUrl || !isValidHttpsUrl(oauth.authorizeUrl)) {
          fail(id, 'OAuth authorizeUrl must be a valid https URL');
        }
      } else {
        if (!oauth.deviceCodeUrl || !isValidHttpsUrl(oauth.deviceCodeUrl)) {
          fail(id, 'OAuth deviceCodeUrl must be a valid https URL');
        }
        if (oauth.authorizeUrl) {
          fail(id, 'device OAuth flow must not declare authorizeUrl');
        }
      }
      if (!isValidHttpsUrl(oauth.tokenUrl)) {
        fail(id, 'OAuth tokenUrl must be a valid https URL');
      }
      const hasClientId = Boolean(oauth.clientId?.trim());
      const hasClientIdEnv = Boolean(oauth.clientIdEnv?.trim());
      // OpenRouter's key exchange is client-less by design; every other
      // client-using flow ships exactly one client id source.
      if (id === 'openrouter') {
        if (hasClientId || hasClientIdEnv) {
          fail(id, 'OpenRouter OAuth must declare neither clientId nor clientIdEnv');
        }
      } else if (hasClientId === hasClientIdEnv) {
        fail(id, 'OAuth must declare exactly one of clientId and clientIdEnv');
      }
      if (oauth.redirectUri !== undefined) {
        try {
          const parsed = new URL(oauth.redirectUri);
          if (!parsed.hostname || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            fail(id, 'OAuth redirectUri must be a valid http(s) URL');
          }
        } catch {
          fail(id, 'OAuth redirectUri must be a valid http(s) URL');
        }
      }
    }

    if (preset.modelsUrl === null) {
      // Explicit opt-out of the connection probe; nothing to validate.
    } else if (preset.modelsUrl !== undefined && !isValidHttpsUrl(preset.modelsUrl)) {
      fail(id, 'modelsUrl must be null or a valid https URL');
    }

    if (preset.headers) {
      for (const [name, value] of Object.entries(preset.headers)) {
        const lowered = name.toLowerCase();
        if (lowered === 'authorization' || lowered === 'x-api-key') {
          fail(id, `static header ${name} must not carry credentials`);
        }
        if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
          fail(id, `static header ${name} contains CR/LF`);
        }
        if (!name.trim()) fail(id, 'static header name is empty');
      }
    }

    for (const envKey of preset.envKeys) {
      const key = envKey.trim();
      if (!key) {
        fail(id, 'has an empty env key');
        continue;
      }
      // Shared env keys are allowed only inside one declared group: every
      // preset using the key must carry the same non-empty envKeyGroup.
      const existing = envOwners.get(key);
      const group = preset.envKeyGroup?.trim() || undefined;
      if (existing) {
        const shared = existing.group !== undefined && existing.group === group;
        if (!shared) fail(id, `env key ${key} is already used by ${existing.owner}`);
      } else {
        envOwners.set(key, { owner: id, group });
      }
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
