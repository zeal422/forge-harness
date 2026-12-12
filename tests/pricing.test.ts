import { describe, expect, it } from 'vitest';
import { estimateCostUsd, getModelPricing } from '@/lib/pricing';

describe('getModelPricing', () => {
  it('returns published rates for known provider/model pairs', () => {
    expect(getModelPricing('openai', 'gpt-4o-mini')).toEqual({
      inputUsdPerMtok: 0.15,
      outputUsdPerMtok: 0.6,
    });
    expect(getModelPricing('anthropic', 'claude-sonnet-4-5')).toEqual({
      inputUsdPerMtok: 3,
      outputUsdPerMtok: 15,
    });
  });

  it('returns zero-rate pricing for local models', () => {
    expect(getModelPricing('ollama', 'qwen3-coder')).toEqual({
      inputUsdPerMtok: 0,
      outputUsdPerMtok: 0,
    });
  });

  it('returns null for unknown models and providers', () => {
    expect(getModelPricing('openai', 'gpt-99-future')).toBeNull();
    expect(getModelPricing('unknown-provider', 'gpt-4o')).toBeNull();
    expect(getModelPricing('', '')).toBeNull();
  });
});

describe('estimateCostUsd', () => {
  it('computes input + output cost from token counts', () => {
    const cost = estimateCostUsd('openai', 'gpt-4o-mini', {
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
      totalTokens: 2_000_000,
    });
    expect(cost).toBeCloseTo(0.15 + 0.6, 10);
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
      estimateCostUsd('openai', 'gpt-4o-mini', {
        promptTokens: -5,
        completionTokens: 0,
        totalTokens: 0,
      }),
    ).toBe(0);
  });
});
