import type { ConfigProviderSummary } from './types';

/**
 * Providers offered by the per-session pickers (composer, run panel, and
 * Settings defaults): configured ones, credential-free local runtimes, and
 * the provider currently in effect. The current provider stays selectable
 * even without a key so a loaded session or saved default never renders
 * blank; unconfigured cloud presets stay in Settings > Providers and the
 * full catalog, where keys are added. Catalog order is preserved.
 */
export function selectSelectableProviders(
  providers: readonly ConfigProviderSummary[],
  currentProviderId: string | readonly string[] | null | undefined,
): ConfigProviderSummary[] {
  // Draft-based pickers pass both the draft selection and the saved value:
  // switching the draft must not make the saved provider unselectable
  // before the user saves or discards.
  const currentIds = new Set(
    Array.isArray(currentProviderId) ? currentProviderId : [currentProviderId],
  );
  return providers.filter(
    (provider) => provider.configured || !provider.requiresAuth || currentIds.has(provider.id),
  );
}

/**
 * Option hint beside a provider label: credential-free runtimes are local,
 * an unconfigured current provider shows that it has no key yet, and a
 * configured provider needs no hint.
 */
export function providerOptionHint(provider: ConfigProviderSummary): string | undefined {
  if (!provider.requiresAuth) return 'local';
  if (provider.configured) return undefined;
  return 'no key';
}
