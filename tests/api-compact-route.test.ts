import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  result: {
    ok: false,
    reason: 'running',
    droppedMessages: 0,
    droppedToolCalls: 0,
    charsBefore: 0,
    charsAfter: null as number | null,
    overBudget: null as boolean | null,
    maxChars: 160_000,
    summary: null as string | null,
    summarySource: null as 'model' | 'fallback' | null,
  },
}));

vi.mock('@/lib/agent/session-compact', () => ({
  compactSessionHistory: async () => mockState.result,
}));

import { POST } from '@/app/api/sessions/[id]/compact/route';

function compactRequest(): Promise<Response> {
  return POST(
    new Request('http://localhost/api/sessions/s1/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
    { params: Promise.resolve({ id: 's1' }) },
  );
}

beforeEach(() => {
  mockState.result = {
    ok: false,
    reason: 'running',
    droppedMessages: 0,
    droppedToolCalls: 0,
    charsBefore: 0,
    charsAfter: null,
    overBudget: null,
    maxChars: 160_000,
    summary: null,
    summarySource: null,
  };
});

describe('compact route running contract', () => {
  it('returns early running refusals as 200 result JSON with null budget fields', async () => {
    const res = await compactRequest();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      reason: 'running',
      charsAfter: null,
      overBudget: null,
      maxChars: 160_000,
      summarySource: null,
    });
  });

  it('returns transaction running refusals as 200 result JSON with refreshed counts', async () => {
    mockState.result = {
      ok: false,
      reason: 'running',
      droppedMessages: 0,
      droppedToolCalls: 0,
      charsBefore: 200_000,
      charsAfter: 220_008,
      overBudget: true,
      maxChars: 160_000,
      summary: null,
      summarySource: null,
    };
    const res = await compactRequest();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      reason: 'running',
      charsAfter: 220_008,
      overBudget: true,
    });
  });

  it('keeps missing-session as 404 and credential failures as 500', async () => {
    mockState.result = { ...mockState.result, reason: 'missing-session' };
    const missing = await compactRequest();
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ error: 'Session not found.' });

    mockState.result = {
      ...mockState.result,
      reason: 'error',
      charsAfter: 0,
      overBudget: false,
      error: 'factory down',
    } as typeof mockState.result & { error: string };
    const failed = await compactRequest();
    expect(failed.status).toBe(500);
    await expect(failed.json()).resolves.toMatchObject({ error: 'factory down' });
  });
  it('serializes summarySource on success results', async () => {
    mockState.result = {
      ok: true,
      reason: 'compacted',
      droppedMessages: 3,
      droppedToolCalls: 1,
      charsBefore: 5000,
      charsAfter: 1000,
      overBudget: false,
      maxChars: 160_000,
      summary:
        'Older context omitted (3 messages, ~4k chars). Ask the user if earlier details are needed.',
      summarySource: 'fallback',
    };
    const res = await compactRequest();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      summarySource: 'fallback',
    });
  });
});
