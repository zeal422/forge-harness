import { beforeEach, describe, expect, it } from 'vitest';
import { createLLMClientFor } from '@/lib/providers/llm-factory';
import { AnthropicClient, OpenAICompatibleClient, ZaiLLMClient } from '@/lib/agent/llm';
import { ProviderError } from '@/lib/providers/types';
import { HarnessStore } from '@/lib/db';
import { listProviderPresets } from '@/lib/providers/registry';

const store = new HarnessStore(':memory:');

beforeEach(() => {
  store.deleteProviderCredential('deepseek');
  store.deleteProviderCredential('anthropic');
  store.deleteProviderCredential('zai');
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.ZAI_API_KEY;
  delete process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_ID;
});

describe('createLLMClientFor', () => {
  it('returns the Z.AI client for stored keys', async () => {
    store.setProviderCredential('zai', { kind: 'api-key', apiKey: 'sk-zai-12345' });
    const client = await createLLMClientFor(store, 'zai');
    expect(client).toBeInstanceOf(ZaiLLMClient);
    store.deleteProviderCredential('zai');
  });

  it('rejects the Z.AI provider when unauthenticated', async () => {
    await expect(createLLMClientFor(store, 'zai')).rejects.toThrow(/ZAI_API_KEY/);
  });

  it('returns an OpenAI-compatible client for stored keys', async () => {
    store.setProviderCredential('deepseek', { kind: 'api-key', apiKey: 'sk-deepseek-123' });
    const client = await createLLMClientFor(store, 'deepseek');
    expect(client).toBeInstanceOf(OpenAICompatibleClient);
  });

  it('returns an OpenAI-compatible client for environment keys', async () => {
    process.env.DEEPSEEK_API_KEY = 'sk-env-12345678';
    const client = await createLLMClientFor(store, 'deepseek');
    expect(client).toBeInstanceOf(OpenAICompatibleClient);
  });

  it('returns the Anthropic client for stored Anthropic keys', async () => {
    store.setProviderCredential('anthropic', { kind: 'api-key', apiKey: 'sk-ant-123456' });
    const client = await createLLMClientFor(store, 'anthropic');
    expect(client).toBeInstanceOf(AnthropicClient);
  });

  it('returns an auth-less client for local runtimes', async () => {
    const client = await createLLMClientFor(store, 'ollama');
    expect(client).toBeInstanceOf(OpenAICompatibleClient);
  });

  it('rejects unauthenticated cloud providers with a helpful error', async () => {
    await expect(createLLMClientFor(store, 'deepseek')).rejects.toThrow(ProviderError);
    await expect(createLLMClientFor(store, 'groq')).rejects.toThrow(/GROQ_API_KEY/);
  });

  it('throws for unknown providers', async () => {
    await expect(createLLMClientFor(store, 'not-a-provider')).rejects.toThrow(/Unknown provider/);
  });

  it('wires every catalog preset to the adapter its kind promises', async () => {
    for (const preset of listProviderPresets()) {
      store.deleteProviderCredential(preset.id);
      if (preset.requiresAuth) {
        store.setProviderCredential(preset.id, { kind: 'api-key', apiKey: 'sk-test-key' });
      }
      const client = await createLLMClientFor(store, preset.id);
      if (preset.id === 'zai') {
        expect(client, preset.id).toBeInstanceOf(ZaiLLMClient);
      } else if (preset.kind === 'anthropic') {
        expect(client, preset.id).toBeInstanceOf(AnthropicClient);
      } else {
        expect(client, preset.id).toBeInstanceOf(OpenAICompatibleClient);
      }
      store.deleteProviderCredential(preset.id);
    }
  });
});
