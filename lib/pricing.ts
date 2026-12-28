import type { TokenUsage } from './types';

/**
 * Best-effort cost estimates from each vendor's published per-million-token
 * rates (USD). Rates drift; the numbers here are informational only and
 * unknown models simply report no cost instead of guessing.
 *
 * Shape: [inputUsdPerMtok, outputUsdPerMtok].
 */
const PRICING: Record<string, Record<string, [number, number]>> = {
  openai: {
    'gpt-6.3-astra': [8, 40],
    'gpt-6.2-sol': [2, 10],
    'gpt-6.1-terra': [1, 5],
    'gpt-6-luna': [0.1, 0.5],
  },
  anthropic: {
    'claude-opus-5-6': [4, 20],
    'claude-sonnet-5-6': [2, 10],
    'claude-haiku-5-5': [0.1, 0.5],
    'claude-fable-5-2': [8, 40],
  },
  gemini: {
    'gemini-4-carbon': [4, 20],
    'gemini-4-neon': [3, 15],
  },
  xai: {
    'grok-4.7': [2, 6],
    'grok-4.6': [2, 6],
    'grok-4.5': [2, 6],
  },
  mistral: {
    'mistral-large-4-0': [0.7, 2.1],
  },
  deepseek: {
    'deepseek-flash': [0.3, 1.2],
    'deepseek-v4-pro': [1.32, 3.96],
  },
  zai: {
    'glm-5.4': [1.4, 4.4],
    'glm-5.3': [1.4, 4.4],
    'glm-5.3-flash': [0.15, 0.5],
  },
  zhipu: {
    'glm-5.4': [1.4, 4.4],
    'glm-5.3': [1.4, 4.4],
    'glm-5.3-flash': [0.15, 0.5],
  },
  qwen: {
    'qwen4-max': [1.5, 4.5],
  },
  groq: {
    'openai/gpt-oss-120b': [0.33, 0.71],
    'openai/gpt-oss-20b': [0.17, 0.36],
    'qwen/qwen3.8-27b': [0.8, 4],
  },
  openrouter: {
    'openai/gpt-6.3-astra': [8, 40],
    'anthropic/claude-sonnet-5.6': [2, 10],
    'google/gemini-4-carbon': [4, 20],
  },
  ollama: {
    // Local inference is free.
    qwen4: [0, 0],
    'mistral-5-flash': [0, 0],
    'glm-5.3-flash': [0, 0],
    'deepseek-v4.1-flash': [0, 0],
    'kimi-k3.1-pro': [0, 0],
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

/**
 * Published long-context tiers: past the prompt threshold the whole request
 * bills at the multiplied rates. GPT-6.x doubles input and charges 1.5x
 * output past 272k prompt tokens; Haiku 5.5 bills 0.50/2.50 (5x its base
 * rates) past 100k; Grok 4.x doubles input and output at 200k or more.
 * The routed OpenRouter Astra id carries the same published tier.
 */
const LONG_CONTEXT_TIERS: Array<{
  providerId: string;
  model: string;
  promptThreshold: number;
  inputMultiplier: number;
  outputMultiplier: number;
  /** True when the published tier starts AT the threshold (>=) instead of past it (>). */
  inclusive?: boolean;
}> = [
  {
    providerId: 'anthropic',
    model: 'claude-haiku-5-5',
    promptThreshold: 100_000,
    inputMultiplier: 5,
    outputMultiplier: 5,
  },
  {
    providerId: 'openai',
    model: 'gpt-6.3-astra',
    promptThreshold: 272_000,
    inputMultiplier: 2,
    outputMultiplier: 1.5,
  },
  {
    providerId: 'openai',
    model: 'gpt-6.2-sol',
    promptThreshold: 272_000,
    inputMultiplier: 2,
    outputMultiplier: 1.5,
  },
  {
    providerId: 'openai',
    model: 'gpt-6.1-terra',
    promptThreshold: 272_000,
    inputMultiplier: 2,
    outputMultiplier: 1.5,
  },
  {
    providerId: 'openai',
    model: 'gpt-6-luna',
    promptThreshold: 272_000,
    inputMultiplier: 2,
    outputMultiplier: 1.5,
  },
  {
    providerId: 'openrouter',
    model: 'openai/gpt-6.3-astra',
    promptThreshold: 272_000,
    inputMultiplier: 2,
    outputMultiplier: 1.5,
  },
  {
    providerId: 'xai',
    model: 'grok-4.7',
    promptThreshold: 200_000,
    inputMultiplier: 2,
    outputMultiplier: 2,
    inclusive: true,
  },
  {
    providerId: 'xai',
    model: 'grok-4.6',
    promptThreshold: 200_000,
    inputMultiplier: 2,
    outputMultiplier: 2,
    inclusive: true,
  },
  {
    providerId: 'xai',
    model: 'grok-4.5',
    promptThreshold: 200_000,
    inputMultiplier: 2,
    outputMultiplier: 2,
    inclusive: true,
  },
];

/** Cost of a single usage sample in USD (0 when pricing is unknown). */
export function estimateCostUsd(providerId: string, model: string, usage: TokenUsage): number {
  const pricing = getModelPricing(providerId, model);
  if (!pricing) return 0;
  let { inputUsdPerMtok, outputUsdPerMtok } = pricing;
  const tier = LONG_CONTEXT_TIERS.find(
    (entry) => entry.providerId === providerId && entry.model === model,
  );
  const overThreshold = tier
    ? tier.inclusive
      ? usage.promptTokens >= tier.promptThreshold
      : usage.promptTokens > tier.promptThreshold
    : false;
  if (tier && overThreshold) {
    inputUsdPerMtok *= tier.inputMultiplier;
    outputUsdPerMtok *= tier.outputMultiplier;
  }
  const cost =
    (usage.promptTokens / 1_000_000) * inputUsdPerMtok +
    (usage.completionTokens / 1_000_000) * outputUsdPerMtok;
  // Guard against negative or NaN garbage from odd providers.
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}
