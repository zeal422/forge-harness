import type { TokenUsage } from './types';

/**
 * Best-effort cost estimates from each vendor's published per-million-token
 * rates (USD). Rates drift; the numbers here are informational only and
 * unknown models simply report no cost instead of guessing.
 *
 * Shape: [inputUsdPerMtok, outputUsdPerMtok].
 */
const PRICING: Record<string, Record<string, [number, number]>> = {
  zai: {
    'glm-4-plus': [7, 7],
  },
  deepseek: {
    'deepseek-chat': [0.27, 1.1],
    'deepseek-reasoner': [0.55, 2.19],
  },
  openai: {
    'gpt-4o': [2.5, 10],
    'gpt-4o-mini': [0.15, 0.6],
    'o4-mini': [1.1, 4.4],
  },
  anthropic: {
    'claude-sonnet-4-5': [3, 15],
    'claude-haiku-4-5': [0.8, 4],
  },
  groq: {
    'llama-3.3-70b-versatile': [0.59, 0.79],
  },
  openrouter: {
    'openai/gpt-4o-mini': [0.15, 0.6],
    'anthropic/claude-sonnet-4.5': [3, 15],
  },
  ollama: {
    // Local inference is free.
    'qwen3-coder': [0, 0],
    'llama3.1': [0, 0],
  },
};

export interface ModelPricing {
  inputUsdPerMtok: number;
  outputUsdPerMtok: number;
}

/** Returns published pricing for a model, or null when the rate is unknown. */
export function getModelPricing(providerId: string, model: string): ModelPricing | null {
  const entry = PRICING[providerId]?.[model];
  if (!entry) return null;
  return { inputUsdPerMtok: entry[0]!, outputUsdPerMtok: entry[1]! };
}

/** Cost of a single usage sample in USD (0 when pricing is unknown). */
export function estimateCostUsd(providerId: string, model: string, usage: TokenUsage): number {
  const pricing = getModelPricing(providerId, model);
  if (!pricing) return 0;
  const cost =
    (usage.promptTokens / 1_000_000) * pricing.inputUsdPerMtok +
    (usage.completionTokens / 1_000_000) * pricing.outputUsdPerMtok;
  // Guard against negative or NaN garbage from odd providers.
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}
