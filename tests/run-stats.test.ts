import { beforeEach, describe, expect, it } from 'vitest';
import { HarnessStore, resetStoreForTests } from '@/lib/db';
import { PROVIDER_PRESETS } from '@/lib/providers/presets';
import { estimateCharsToTokens, estimateTokens } from '@/lib/utils';

beforeEach(() => {
  resetStoreForTests();
});

describe('run stats recording', () => {
  it('accumulates counters across runs but replaces run identity', () => {
    const store = new HarnessStore(':memory:');
    const sessionId = store.createSession({ model: 'glm-5.4' }).id;
    try {
      store.mergeStats(sessionId, {
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        toolCalls: 2,
        turns: 2,
        durationMs: 1200,
        costUsd: 0.01,
        providerId: 'zai',
        model: 'glm-5.4',
      });
      store.mergeStats(sessionId, {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        toolCalls: 1,
        turns: 1,
        durationMs: 300,
        costUsd: 0.002,
        providerId: 'deepseek',
        model: 'deepseek-flash',
      });

      const session = store.getSession(sessionId)!;
      // Counters accumulate across runs.
      expect(session.stats.promptTokens).toBe(110);
      expect(session.stats.totalTokens).toBe(165);
      expect(session.stats.toolCalls).toBe(3);
      expect(session.stats.turns).toBe(3);
      expect(session.stats.durationMs).toBe(1500);
      // Identity describes the most recent run and replaces, never sums.
      expect(session.stats.providerId).toBe('deepseek');
      expect(session.stats.model).toBe('deepseek-flash');
    } finally {
      store.close();
    }
  });

  it('keeps identity absent until a run reports it', () => {
    const store = new HarnessStore(':memory:');
    const sessionId = store.createSession().id;
    try {
      const session = store.getSession(sessionId)!;
      expect(session.stats.providerId).toBeUndefined();
      expect(session.stats.model).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('merging without identity preserves the recorded identity', () => {
    const store = new HarnessStore(':memory:');
    const sessionId = store.createSession().id;
    try {
      store.mergeStats(sessionId, { providerId: 'zai', model: 'glm-5.4', toolCalls: 1 });
      store.mergeStats(sessionId, { toolCalls: 1 });
      const session = store.getSession(sessionId)!;
      expect(session.stats.providerId).toBe('zai');
      expect(session.stats.model).toBe('glm-5.4');
      expect(session.stats.toolCalls).toBe(2);
    } finally {
      store.close();
    }
  });
});

describe('context meter inputs', () => {
  it('estimates tokens from character counts with the documented heuristic', () => {
    expect(estimateCharsToTokens(0)).toBe(0);
    expect(estimateCharsToTokens(400)).toBe(100);
    expect(estimateCharsToTokens(401)).toBe(101);
    expect(estimateTokens('abcd'.repeat(25))).toBe(25);
  });

  it('documents context windows only where they are actually known', () => {
    const zai = PROVIDER_PRESETS.find((preset) => preset.id === 'zai')!;
    expect(zai.models.find((model) => model.id === 'glm-5.4')?.contextWindow).toBe(1_000_000);
    const zhipu = PROVIDER_PRESETS.find((preset) => preset.id === 'zhipu')!;
    expect(zhipu.models.find((model) => model.id === 'glm-5.4')?.contextWindow).toBe(1_000_000);
    // Models without a documented window stay honest: no invented limit.
    const custom = PROVIDER_PRESETS.find((preset) => preset.id === 'custom')!;
    expect(custom.models.every((model) => model.contextWindow === undefined)).toBe(true);
  });
});
