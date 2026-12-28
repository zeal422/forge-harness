import { describe, expect, it } from 'vitest';
import { resolveEffectiveDefaults, resolveSessionCreateDefaults } from '@/lib/app-settings';
import { listProviderPresets } from '@/lib/providers/registry';
import type { AppSettings } from '@/lib/types';

const UNSET: AppSettings = {
  defaultProviderId: null,
  defaultModel: null,
  defaultPermissionMode: null,
  lastProjectId: null,
};

describe('resolveEffectiveDefaults', () => {
  it('falls back to the first catalog preset when nothing is set or configured', () => {
    expect(resolveEffectiveDefaults(UNSET, undefined, { configuredProviderIds: [] })).toEqual({
      providerId: 'openai',
      model: 'gpt-6.2-sol',
      permissionMode: 'default',
    });
  });

  it('falls back to the first configured provider in preset order', () => {
    // Input order does not matter: preset order decides.
    expect(
      resolveEffectiveDefaults(UNSET, undefined, {
        configuredProviderIds: ['deepseek', 'anthropic'],
      }),
    ).toEqual({
      providerId: 'anthropic',
      model: 'claude-sonnet-5-6',
      permissionMode: 'default',
    });
    // A stored model that fits the first configured provider applies.
    const settings: AppSettings = { ...UNSET, defaultModel: 'claude-haiku-5-5' };
    expect(
      resolveEffectiveDefaults(settings, undefined, { configuredProviderIds: ['anthropic'] }).model,
    ).toBe('claude-haiku-5-5');
    // The env provider still wins over the configured fallback.
    expect(
      resolveEffectiveDefaults(UNSET, 'openai', { configuredProviderIds: ['anthropic'] })
        .providerId,
    ).toBe('openai');
    // Credential-free local runtimes are not configured providers: with no
    // credential anywhere the catalog first preset resolves, never ollama
    // merely for needing no key.
    expect(
      resolveEffectiveDefaults(UNSET, undefined, { configuredProviderIds: [] }).providerId,
    ).not.toBe('ollama');
  });

  it('uses the environment provider when no setting is stored', () => {
    expect(resolveEffectiveDefaults(UNSET, 'anthropic')).toEqual({
      providerId: 'anthropic',
      model: 'claude-sonnet-5-6',
      permissionMode: 'default',
    });
  });

  it('ignores an unknown environment provider', () => {
    expect(
      resolveEffectiveDefaults(UNSET, 'no-such-provider', { configuredProviderIds: [] }).providerId,
    ).toBe('openai');
  });

  it('prefers a valid stored pair and stored mode over the environment', () => {
    const settings: AppSettings = {
      defaultProviderId: 'openai',
      defaultModel: 'gpt-6.2-sol',
      defaultPermissionMode: 'plan',
      lastProjectId: null,
    };
    expect(resolveEffectiveDefaults(settings, 'anthropic')).toEqual({
      providerId: 'openai',
      model: 'gpt-6.2-sol',
      permissionMode: 'plan',
    });
  });

  it('uses the preset default model when only the stored provider is set', () => {
    const settings: AppSettings = { ...UNSET, defaultProviderId: 'anthropic' };
    expect(resolveEffectiveDefaults(settings, undefined).model).toBe('claude-sonnet-5-6');
  });

  it('falls back to the preset default model when the stored model is foreign', () => {
    const settings: AppSettings = {
      ...UNSET,
      defaultProviderId: 'anthropic',
      defaultModel: 'glm-5.3-flash',
    };
    expect(resolveEffectiveDefaults(settings, undefined).model).toBe('claude-sonnet-5-6');
  });

  it('applies a stored model against the environment provider when no provider is stored', () => {
    const settings: AppSettings = { ...UNSET, defaultModel: 'claude-haiku-5-5' };
    expect(resolveEffectiveDefaults(settings, 'anthropic')).toEqual({
      providerId: 'anthropic',
      model: 'claude-haiku-5-5',
      permissionMode: 'default',
    });
  });

  it('falls back when a null-provider stored model is foreign to the environment provider', () => {
    const settings: AppSettings = { ...UNSET, defaultModel: 'gpt-6.2-sol' };
    expect(resolveEffectiveDefaults(settings, 'anthropic').model).toBe('claude-sonnet-5-6');
  });

  it('always resolves a model of the resolved provider and honors a stored model that fits', () => {
    // Deterministic sweep over the stored/env/model combinations the PATCH
    // route can persist: resolution must stay inside the resolved preset,
    // and a stored model that belongs to that preset must survive. This is
    // the invariant the route pair validation relies on.
    const presets = listProviderPresets();
    const providerChoices: Array<string | null> = [null, 'anthropic', 'openai', 'zai', 'removed'];
    const envChoices: Array<string | undefined> = [undefined, 'anthropic', 'openai', 'removed'];
    const modelChoices: Array<string | null> = [
      null,
      'claude-haiku-5-5',
      'claude-sonnet-5-6',
      'gpt-6.2-sol',
      'glm-5.3-flash',
      'no-such-model',
    ];
    for (const defaultProviderId of providerChoices) {
      for (const envProviderId of envChoices) {
        for (const defaultModel of modelChoices) {
          const effective = resolveEffectiveDefaults(
            { ...UNSET, defaultProviderId, defaultModel },
            envProviderId,
            { configuredProviderIds: [] },
          );
          const preset = presets.find((item) => item.id === effective.providerId)!;
          expect(preset.models.some((model) => model.id === effective.model)).toBe(true);
          if (defaultModel !== null && preset.models.some((model) => model.id === defaultModel)) {
            expect(effective.model).toBe(defaultModel);
          }
        }
      }
    }
  });

  it('coerces the effective permission mode to auto on hosted deployments', () => {
    const settings: AppSettings = { ...UNSET, defaultPermissionMode: 'plan' };
    expect(resolveEffectiveDefaults(settings, undefined).permissionMode).toBe('plan');
    expect(resolveEffectiveDefaults(settings, undefined, { hosted: true }).permissionMode).toBe(
      'auto',
    );
  });

  it('ignores an unknown stored provider in favor of the environment', () => {
    const settings: AppSettings = {
      ...UNSET,
      defaultProviderId: 'removed-provider',
      defaultModel: 'whatever',
    };
    const effective = resolveEffectiveDefaults(settings, 'anthropic');
    expect(effective.providerId).toBe('anthropic');
    expect(effective.model).toBe('claude-sonnet-5-6');
  });
});

describe('resolveSessionCreateDefaults', () => {
  const stored: AppSettings = {
    defaultProviderId: 'anthropic',
    defaultModel: 'claude-sonnet-5-6',
    defaultPermissionMode: 'plan',
    lastProjectId: null,
  };

  it('applies stored defaults when every field is omitted', () => {
    expect(resolveSessionCreateDefaults(stored, {}, undefined, false)).toEqual({
      providerId: 'anthropic',
      model: 'claude-sonnet-5-6',
      permissionMode: 'plan',
    });
  });

  it('applies a null-provider stored model under the environment fallback', () => {
    const settings: AppSettings = { ...UNSET, defaultModel: 'claude-haiku-5-5' };
    expect(resolveSessionCreateDefaults(settings, {}, 'anthropic', false)).toEqual({
      providerId: 'anthropic',
      model: 'claude-haiku-5-5',
      permissionMode: 'default',
    });
  });

  it('lands a bare provider switch on that preset default model', () => {
    const resolved = resolveSessionCreateDefaults(
      stored,
      { providerId: 'openai' },
      undefined,
      false,
    );
    expect(resolved.providerId).toBe('openai');
    expect(resolved.model).toBe('gpt-6.2-sol');
  });

  it('falls back to the effective model for an unknown provider', () => {
    const resolved = resolveSessionCreateDefaults(
      stored,
      { providerId: 'unknown-preset' },
      undefined,
      false,
    );
    expect(resolved.model).toBe('claude-sonnet-5-6');
  });

  it('lets explicit fields win and coerces the mode when hosted', () => {
    expect(
      resolveSessionCreateDefaults(
        stored,
        { providerId: 'openai', model: 'custom-model', permissionMode: 'default' },
        undefined,
        false,
      ),
    ).toEqual({ providerId: 'openai', model: 'custom-model', permissionMode: 'default' });
    expect(
      resolveSessionCreateDefaults(stored, { permissionMode: 'plan' }, undefined, true)
        .permissionMode,
    ).toBe('auto');
  });
});
