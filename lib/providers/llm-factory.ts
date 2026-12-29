import {
  AnthropicClient,
  OpenAICompatibleClient,
  OpenAIResponsesClient,
  ZaiLLMClient,
} from '../agent/llm';
import type { LLMClient } from '../agent/types';
import { resolveProviderAuth } from './credentials';
import { requireProviderPreset } from './registry';
import { ProviderError } from './types';
import type { HarnessStore } from '../db';

export async function createLLMClientFor(
  store: HarnessStore,
  providerId: string,
): Promise<LLMClient> {
  const preset = requireProviderPreset(providerId);
  const auth = await resolveProviderAuth(store, providerId);
  if (auth.kind === 'none') {
    if (!preset.requiresAuth) {
      return new OpenAICompatibleClient(preset, auth);
    }
    throw new ProviderError(auth.reason, providerId, 'PROVIDER_NOT_AUTHENTICATED');
  }
  // Z.AI speaks the generic OpenAI-compatible protocol with the user's own
  // key; its client only adds endpoint quirks (text-only images, thinking).
  if (preset.id === 'zai') {
    return new ZaiLLMClient(preset, auth);
  }
  if (preset.kind === 'anthropic') {
    return new AnthropicClient(preset, auth);
  }
  if (preset.kind === 'responses') {
    return new OpenAIResponsesClient(preset, auth);
  }
  // GPT-6.x tool calling goes through the Responses API; the client itself
  // delegates text-only requests back to Chat Completions.
  if (preset.id === 'openai') {
    return new OpenAIResponsesClient(preset, auth);
  }
  return new OpenAICompatibleClient(preset, auth);
}
