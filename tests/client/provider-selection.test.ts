import { describe, expect, it } from 'vitest';
import { providerOptionHint, selectSelectableProviders } from '@/lib/client/provider-selection';
import type { ConfigProviderSummary } from '@/lib/client/types';

function summary(overrides: Partial<ConfigProviderSummary> = {}): ConfigProviderSummary {
  return {
    id: 'openai',
    label: 'OpenAI',
    models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }],
    defaultModel: 'gpt-6.2-sol',
    authMethods: ['api-key'],
    requiresAuth: true,
    configured: false,
    oauthAvailable: false,
    ...overrides,
  };
}

const catalog: ConfigProviderSummary[] = [
  summary({ id: 'openai', label: 'OpenAI' }),
  summary({ id: 'anthropic', label: 'Anthropic', configured: true }),
  summary({ id: 'nvidia', label: 'NVIDIA NIM', configured: true }),
  summary({ id: 'ollama', label: 'Ollama (local)', requiresAuth: false, authMethods: [] }),
  summary({ id: 'custom', label: 'Custom / self-hosted', requiresAuth: false, authMethods: [] }),
];

function ids(providers: ConfigProviderSummary[]): string[] {
  return providers.map((provider) => provider.id);
}

describe('selectSelectableProviders', () => {
  it('keeps configured, credential-free, and current providers in catalog order', () => {
    expect(ids(selectSelectableProviders(catalog, 'openai'))).toEqual([
      'openai',
      'anthropic',
      'nvidia',
      'ollama',
      'custom',
    ]);
  });

  it('drops unconfigured cloud providers that are not current', () => {
    expect(ids(selectSelectableProviders(catalog, undefined))).toEqual([
      'anthropic',
      'nvidia',
      'ollama',
      'custom',
    ]);
    expect(ids(selectSelectableProviders(catalog, null))).toEqual([
      'anthropic',
      'nvidia',
      'ollama',
      'custom',
    ]);
  });

  it('keeps every listed current provider for draft-based pickers', () => {
    const draftCatalog = [
      summary({ id: 'openai', label: 'OpenAI' }),
      summary({ id: 'anthropic', label: 'Anthropic' }),
      summary({ id: 'nvidia', label: 'NVIDIA NIM', configured: true }),
    ];
    // Draft moved to anthropic while openai is still the saved value: both
    // stay selectable so the draft change can be reverted before saving.
    expect(ids(selectSelectableProviders(draftCatalog, ['anthropic', 'openai']))).toEqual([
      'openai',
      'anthropic',
      'nvidia',
    ]);
    expect(ids(selectSelectableProviders(draftCatalog, 'anthropic'))).toEqual([
      'anthropic',
      'nvidia',
    ]);
  });

  it('keeps an unconfigured current provider after its key was deleted', () => {
    // A loaded session on an unconfigured provider must never render blank.
    expect(ids(selectSelectableProviders(catalog, 'openai'))).toContain('openai');
  });

  it('returns an empty list when nothing is configured, local, or current', () => {
    const cloudOnly = [summary({ id: 'openai' }), summary({ id: 'xai', label: 'xAI (Grok)' })];
    expect(selectSelectableProviders(cloudOnly, undefined)).toEqual([]);
    expect(selectSelectableProviders([], 'openai')).toEqual([]);
  });

  it('does not mutate the source catalog', () => {
    const source = [...catalog];
    selectSelectableProviders(source, undefined);
    expect(source).toEqual(catalog);
  });
});

describe('providerOptionHint', () => {
  it('marks credential-free providers local', () => {
    expect(providerOptionHint(summary({ requiresAuth: false }))).toBe('local');
    expect(providerOptionHint(summary({ requiresAuth: false, configured: true }))).toBe('local');
  });

  it('shows no hint for a configured cloud provider', () => {
    expect(providerOptionHint(summary({ configured: true }))).toBeUndefined();
  });

  it('shows no key for an unconfigured cloud provider', () => {
    expect(providerOptionHint(summary({ configured: false }))).toBe('no key');
  });
});
