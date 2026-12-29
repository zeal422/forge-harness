import { describe, expect, it, vi } from 'vitest';
import {
  getProviderPreset,
  listProviderPresets,
  providerKind,
  requireProviderPreset,
} from '@/lib/providers/registry';

describe('provider registry', () => {
  it('exposes a stable list of presets', () => {
    const ids = listProviderPresets().map((preset) => preset.id);
    for (const id of [
      'zai',
      'openai',
      'anthropic',
      'gemini',
      'xai',
      'mistral',
      'deepseek',
      'qwen',
      'zhipu',
      'moonshot',
      'groq',
      'cerebras',
      'together',
      'fireworks',
      'deepinfra',
      'siliconflow',
      'novita',
      'nebius',
      'openrouter',
      'zenmux',
      'ollama',
      'custom',
    ]) {
      expect(ids).toContain(id);
    }
  });

  it('leads with first-party providers and keeps Z.AI in the regional group', () => {
    const presets = listProviderPresets();
    expect(presets[0]!.id).toBe('openai');
    const ids = presets.map((preset) => preset.id);
    expect(ids.indexOf('zai')).toBeGreaterThan(ids.indexOf('zhipu'));
    expect(ids.indexOf('zai')).toBeLessThan(ids.indexOf('moonshot'));
    const zai = requireProviderPreset('zai');
    expect(zai.defaultModel).toBe('glm-5.4');
    expect(zai.models.map((model) => model.id)).toEqual(['glm-5.4', 'glm-5.3', 'glm-5.3-flash']);
  });

  it('gives every preset the fields the UI needs', () => {
    for (const preset of listProviderPresets()) {
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.models.length).toBeGreaterThan(0);
      expect(preset.defaultModel.length).toBeGreaterThan(0);
      expect(preset.docsUrl).toMatch(/^https:\/\//);
      expect(preset.models.map((model) => model.id)).toContain(preset.defaultModel);
      if (preset.requiresAuth)
        expect(preset.envKeys.length + (preset.oauth ? 1 : 0)).toBeGreaterThan(0);
    }
  });

  it('keeps provider ids and environment keys unique', () => {
    const presets = listProviderPresets();
    const ids = presets.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Count raw keys first: the only permitted duplicate is the ZenMux
    // pair sharing ZENMUX_API_KEY inside their declared group. A third
    // use under any other (or no) group must fail this count.
    const rawKeys = presets.flatMap((preset) => preset.envKeys);
    const counts = new Map<string, number>();
    for (const key of rawKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
    const duplicates = [...counts.entries()].filter(([, count]) => count > 1);
    expect(duplicates).toEqual([['ZENMUX_API_KEY', 2]]);
    const zenmuxUsers = presets
      .filter((preset) => preset.envKeys.includes('ZENMUX_API_KEY'))
      .map((preset) => [preset.id, preset.envKeyGroup]);
    expect(zenmuxUsers).toEqual([
      ['zenmux', 'zenmux'],
      ['zenmux-anthropic', 'zenmux'],
    ]);
  });

  it('ships the custom endpoint preset with a local default', () => {
    const custom = requireProviderPreset('custom');
    expect(custom.kind).toBe('openai-compatible');
    expect(custom.baseUrl).toBe('http://127.0.0.1:8000/v1');
    expect(custom.requiresAuth).toBe(false);
    expect(custom.envKeys).toEqual(['FORGE_CUSTOM_API_KEY']);
    expect(custom.models.length).toBeGreaterThan(0);
    expect(custom.models.map((entry) => entry.id)).toContain(custom.defaultModel);
  });

  it('honors FORGE_<ID>_BASE_URL overrides when the server starts', async () => {
    process.env.FORGE_DEEPSEEK_BASE_URL = 'https://proxy.example.com/v1';
    vi.resetModules();
    const fresh = await import('@/lib/providers/registry');
    expect(fresh.getProviderPreset('deepseek')?.baseUrl).toBe('https://proxy.example.com/v1');
    delete process.env.FORGE_DEEPSEEK_BASE_URL;
    vi.resetModules();
  });

  it('looks up presets by id and throws for unknown ids', () => {
    expect(getProviderPreset('deepseek')?.label).toBe('DeepSeek');
    expect(requireProviderPreset('deepseek').defaultModel).toBe('deepseek-flash');
    expect(() => requireProviderPreset('does-not-exist')).toThrow(/Unknown provider/);
    expect(providerKind('anthropic')).toBe('anthropic');
    expect(providerKind('deepseek')).toBe('openai-compatible');
  });

  it('ships OAuth metadata only for providers with a standard flow', () => {
    const anthropic = requireProviderPreset('anthropic');
    expect(anthropic.oauth?.authorizeUrl).toContain('claude.ai/oauth/authorize');
    expect(anthropic.oauth?.tokenUrl).toContain('console.anthropic.com/v1/oauth/token');
    expect(anthropic.oauth?.clientIdEnv).toBe('FORGE_ANTHROPIC_OAUTH_CLIENT_ID');
    const deepseek = requireProviderPreset('deepseek');
    expect(deepseek.oauth).toBeUndefined();
  });
});
