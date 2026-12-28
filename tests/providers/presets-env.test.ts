import { afterEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL = {
  models: process.env.FORGE_CUSTOM_MODELS,
  baseUrl: process.env.FORGE_CUSTOM_BASE_URL,
};

afterEach(() => {
  if (ORIGINAL.models === undefined) delete process.env.FORGE_CUSTOM_MODELS;
  else process.env.FORGE_CUSTOM_MODELS = ORIGINAL.models;
  if (ORIGINAL.baseUrl === undefined) delete process.env.FORGE_CUSTOM_BASE_URL;
  else process.env.FORGE_CUSTOM_BASE_URL = ORIGINAL.baseUrl;
  vi.resetModules();
});

describe('FORGE_CUSTOM_* presets', () => {
  it('uses FORGE_CUSTOM_MODELS for the custom preset when set', async () => {
    vi.resetModules();
    process.env.FORGE_CUSTOM_MODELS = 'glm-5.4, qwen4-35b-a3b ,,glm-5.4';
    const { PROVIDER_PRESETS } = await import('@/lib/providers/presets');
    const custom = PROVIDER_PRESETS.find((preset) => preset.id === 'custom');
    expect(custom?.models.map((entry) => entry.id)).toEqual([
      'glm-5.4',
      'qwen4-35b-a3b',
      'glm-5.4',
    ]);
    expect(custom?.defaultModel).toBe('glm-5.4');
  });

  it('falls back to the built-in model list when the env vars are unset', async () => {
    vi.resetModules();
    delete process.env.FORGE_CUSTOM_MODELS;
    delete process.env.FORGE_CUSTOM_BASE_URL;
    const { PROVIDER_PRESETS } = await import('@/lib/providers/presets');
    const custom = PROVIDER_PRESETS.find((preset) => preset.id === 'custom');
    expect(custom?.models.map((entry) => entry.id)).toEqual(['qwen4']);
    expect(custom?.baseUrl).toBe('http://127.0.0.1:8000/v1');
  });
});
