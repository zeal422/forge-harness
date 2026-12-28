import { describe, expect, it } from 'vitest';
import { estimateCostUsd, getModelPricing } from '@/lib/pricing';

describe('getModelPricing', () => {
  it('returns published rates for known provider/model pairs', () => {
    expect(getModelPricing('openai', 'gpt-6.2-sol')).toEqual({
      inputUsdPerMtok: 2,
      outputUsdPerMtok: 10,
    });
    expect(getModelPricing('anthropic', 'claude-sonnet-5-6')).toEqual({
      inputUsdPerMtok: 2,
      outputUsdPerMtok: 10,
    });
  });

  it('returns zero-rate pricing for local models', () => {
    expect(getModelPricing('ollama', 'qwen4')).toEqual({
      inputUsdPerMtok: 0,
      outputUsdPerMtok: 0,
    });
  });

  it('returns null for unknown models and providers', () => {
    expect(getModelPricing('openai', 'gpt-99-future')).toBeNull();
    expect(getModelPricing('unknown-provider', 'gpt-6.2-sol')).toBeNull();
    expect(getModelPricing('', '')).toBeNull();
  });
});

describe('estimateCostUsd', () => {
  it('computes input + output cost from token counts', () => {
    const cost = estimateCostUsd('openai', 'gpt-6.2-sol', {
      promptTokens: 100_000,
      completionTokens: 100_000,
      totalTokens: 200_000,
    });
    expect(cost).toBeCloseTo(0.1 * 2 + 0.1 * 10, 10);
  });

  it('keeps short-context rates at exactly 272,000 prompt tokens', () => {
    const cost = estimateCostUsd('openai', 'gpt-6.2-sol', {
      promptTokens: 272_000,
      completionTokens: 1_000_000,
      totalTokens: 1_272_000,
    });
    expect(cost).toBeCloseTo(0.272 * 2 + 10, 10);
    // The listed base rates stay untouched for display purposes.
    expect(getModelPricing('openai', 'gpt-6.2-sol')).toEqual({
      inputUsdPerMtok: 2,
      outputUsdPerMtok: 10,
    });
  });

  it('applies long-context rates to the whole request above 272,000 prompt tokens', () => {
    const cost = estimateCostUsd('openai', 'gpt-6.2-sol', {
      promptTokens: 272_001,
      completionTokens: 1_000_000,
      totalTokens: 1_272_001,
    });
    // Input doubles (2 to 4) and output is 1.5x (10 to 15) for the entire request.
    expect(cost).toBeCloseTo(0.272001 * 4 + 15, 10);
  });

  it('applies the same long-context multipliers to every GPT-6.x model', () => {
    const usage = { promptTokens: 272_001, completionTokens: 1_000_000, totalTokens: 1_272_001 };
    expect(estimateCostUsd('openai', 'gpt-6.3-astra', usage)).toBeCloseTo(0.272001 * 16 + 60, 10);
    expect(estimateCostUsd('openai', 'gpt-6.1-terra', usage)).toBeCloseTo(0.272001 * 2 + 7.5, 10);
    expect(estimateCostUsd('openai', 'gpt-6-luna', usage)).toBeCloseTo(0.272001 * 0.2 + 0.75, 10);
  });

  it('keeps short-context rates for models and routed ids outside the tiers', () => {
    const routed = estimateCostUsd('openrouter', 'anthropic/claude-sonnet-5.6', {
      promptTokens: 272_001,
      completionTokens: 1_000_000,
      totalTokens: 1_272_001,
    });
    expect(routed).toBeCloseTo(0.272001 * 2 + 10, 10);
    const sonnet = estimateCostUsd('anthropic', 'claude-sonnet-5-6', {
      promptTokens: 500_000,
      completionTokens: 1_000_000,
      totalTokens: 1_500_000,
    });
    expect(sonnet).toBeCloseTo(0.5 * 2 + 10, 10);
  });

  it('applies the routed Astra tier only above 272,000 prompt tokens on OpenRouter', () => {
    const below = estimateCostUsd('openrouter', 'openai/gpt-6.3-astra', {
      promptTokens: 271_999,
      completionTokens: 1_000_000,
      totalTokens: 1_271_999,
    });
    expect(below).toBeCloseTo(0.271999 * 8 + 40, 10);
    const atThreshold = estimateCostUsd('openrouter', 'openai/gpt-6.3-astra', {
      promptTokens: 272_000,
      completionTokens: 1_000_000,
      totalTokens: 1_272_000,
    });
    // The published threshold is strict: exactly 272,000 still bills base.
    expect(atThreshold).toBeCloseTo(0.272 * 8 + 40, 10);
    const above = estimateCostUsd('openrouter', 'openai/gpt-6.3-astra', {
      promptTokens: 272_001,
      completionTokens: 1_000_000,
      totalTokens: 1_272_001,
    });
    expect(above).toBeCloseTo(0.272001 * 16 + 60, 10);
    expect(getModelPricing('openrouter', 'openai/gpt-6.3-astra')).toEqual({
      inputUsdPerMtok: 8,
      outputUsdPerMtok: 40,
    });
  });

  it('keeps Haiku 5.5 base rates at exactly 100,000 prompt tokens', () => {
    const cost = estimateCostUsd('anthropic', 'claude-haiku-5-5', {
      promptTokens: 100_000,
      completionTokens: 1_000_000,
      totalTokens: 1_100_000,
    });
    expect(cost).toBeCloseTo(0.1 * 0.1 + 0.5, 10);
    expect(getModelPricing('anthropic', 'claude-haiku-5-5')).toEqual({
      inputUsdPerMtok: 0.1,
      outputUsdPerMtok: 0.5,
    });
  });

  it('applies Haiku 5.5 long-context rates to the whole request above 100,000', () => {
    const cost = estimateCostUsd('anthropic', 'claude-haiku-5-5', {
      promptTokens: 100_001,
      completionTokens: 1_000_000,
      totalTokens: 1_100_001,
    });
    // Input 0.10 to 0.50 and output 0.50 to 2.50 for the entire request.
    expect(cost).toBeCloseTo(0.100001 * 0.5 + 2.5, 10);
  });

  it('keeps Grok base rates below 200,000 prompt tokens', () => {
    const cost = estimateCostUsd('xai', 'grok-4.7', {
      promptTokens: 199_999,
      completionTokens: 1_000_000,
      totalTokens: 1_199_999,
    });
    expect(cost).toBeCloseTo(0.199999 * 2 + 6, 10);
    expect(getModelPricing('xai', 'grok-4.7')).toEqual({ inputUsdPerMtok: 2, outputUsdPerMtok: 6 });
  });

  it('applies Grok long-context rates at exactly 200,000 prompt tokens for every Grok 4.x', () => {
    for (const model of ['grok-4.7', 'grok-4.6', 'grok-4.5']) {
      const atThreshold = estimateCostUsd('xai', model, {
        promptTokens: 200_000,
        completionTokens: 1_000_000,
        totalTokens: 1_200_000,
      });
      expect(atThreshold).toBeCloseTo(0.2 * 4 + 12, 10);
      const above = estimateCostUsd('xai', model, {
        promptTokens: 200_001,
        completionTokens: 1_000_000,
        totalTokens: 1_200_001,
      });
      expect(above).toBeCloseTo(0.200001 * 4 + 12, 10);
    }
  });

  it('returns 0 when pricing is unknown', () => {
    expect(
      estimateCostUsd('openai', 'unknown-model', {
        promptTokens: 1000,
        completionTokens: 10,
        totalTokens: 1010,
      }),
    ).toBe(0);
  });

  it('never returns negative or NaN costs', () => {
    expect(
      estimateCostUsd('openai', 'gpt-6.2-sol', {
        promptTokens: -5,
        completionTokens: 0,
        totalTokens: 0,
      }),
    ).toBe(0);
  });
});
