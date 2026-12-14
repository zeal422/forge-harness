import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_RESPONSE_BUDGET_BYTES, fitSessionResponse } from '@/lib/session-response';
import type { SessionDetail } from '@/lib/types';

const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> = [];

function setEnv(overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>): void {
  if (saved.length === 0) {
    saved = KEYS.map((key) => ({ key, value: process.env[key], present: key in process.env }));
  }
  for (const key of KEYS) {
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
}

afterEach(() => {
  for (const { key, value, present } of saved) {
    if (present) process.env[key] = value;
    else delete process.env[key];
  }
  saved = [];
});

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function baseDetail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: 'detail-1',
    title: 'Title',
    status: 'idle',
    model: 'test-model',
    providerId: 'test-provider',
    permissionMode: 'auto',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 0,
    stats: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    },
    systemPrompt: null,
    todos: [],
    messages: [],
    ...overrides,
  } as SessionDetail;
}

function plainMessage(i: number, content: string): Record<string, unknown> {
  return {
    id: `m-${i}`,
    sessionId: 'detail-1',
    role: 'assistant',
    content,
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
}

describe('fitSessionResponse branch arms', () => {
  it('trims a high surrogate at the middle-truncate head boundary', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        plainMessage(1, `${'a'.repeat(1991)}😀${'b'.repeat(6000)}`),
        plainMessage(2, 'c'.repeat(4_500_000)),
      ],
    } as never);
    const fitted = fitSessionResponse(detail);
    const content = fitted.session.messages[0]!.content;
    expect(content.length).toBeLessThanOrEqual(4000);
    expect(content.startsWith(`${'a'.repeat(1991)}...[truncated]...`)).toBe(true);
    expect(content).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });

  it('walks nested arrays and scalars in the deep string caps', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'go',
          meta: {
            usage: { tags: [['nested'], 42, null, 'x'.repeat(5000)] },
          },
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [
            {
              id: 'c-1',
              messageId: 'm-1',
              tool: 'bash',
              args: 'a'.repeat(5000),
              status: 'success',
              result: 'ok',
              data: { list: [['d'.repeat(5000)]] },
              durationMs: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            {
              id: 'c-2',
              messageId: 'm-1',
              tool: 'write_file',
              args: [['b'.repeat(5000)], { deep: 'c'.repeat(5000) }],
              status: 'success',
              result: 'ok',
              data: '',
              durationMs: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
        plainMessage(2, 'f'.repeat(4_500_000)),
      ],
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    const first = fitted.session.messages[0]!;
    const usage = first.meta.usage as unknown as { tags: unknown[] };
    expect(usage.tags[1]).toBe(42);
    expect(usage.tags[2]).toBeNull();
    expect((usage.tags[3] as string).length).toBe(4000);
    // Deep caps return early on a bare string, so string args pass through.
    expect(first.toolCalls[0]!.args).toBe('a'.repeat(5000));
    const nested = first.toolCalls[1]!.args as unknown as Array<Array<string> | { deep: string }>;
    expect((nested[0] as string[])[0]).toHaveLength(4000);
    expect((nested[1] as { deep: string }).deep).toHaveLength(4000);
  });

  it('returns after the todo slice when no pending is attached', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 500 }, (_, i) => plainMessage(i, 'c'.repeat(5000))),
      todos: Array.from({ length: 200 }, (_, i) => ({
        id: `todo-${i}`,
        content: 't'.repeat(10_000),
        status: 'pending' as const,
      })),
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(500);
    expect(fitted.session.messages[0]!.content).toHaveLength(4000);
    expect(fitted.session.todos).toHaveLength(200);
    expect(fitted.session.todos[0]!.content).toHaveLength(4000);
  });

  it('keeps pending attached when the drop-oldest step fits', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 500 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'assistant',
        content: 'c'.repeat(4000),
        meta: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [
          {
            id: `c-${i}`,
            messageId: `m-${i}`,
            tool: 'bash',
            args: {},
            status: 'success',
            result: 'r'.repeat(4000),
            data: '',
            durationMs: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      })),
    } as never);
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages.length).toBeLessThan(500);
    expect(fitted.pending).toEqual({ approvals: [], questions: [] });
  });

  it('fits at the system-prompt step with and without pending', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const heavyMessage = {
      id: 'm-1',
      sessionId: 'detail-1',
      role: 'assistant',
      content: 'c'.repeat(3000),
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: Array.from({ length: 50 }, (_, i) => ({
        id: `c-${i}`,
        messageId: 'm-1',
        tool: 'write_file',
        args: Object.fromEntries(Array.from({ length: 16 }, (_, k) => [`k${k}`, 'a'.repeat(4000)])),
        status: 'success',
        result: 'ok',
        data: '',
        durationMs: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      })),
    };
    const makeDetail = () =>
      baseDetail({
        systemPrompt: 's'.repeat(20_000),
        todos: Array.from({ length: 200 }, (_, i) => ({
          id: `todo-${i}`,
          content: 't'.repeat(4000),
          status: 'pending' as const,
        })),
        messages: [heavyMessage],
      } as never);

    const withoutPending = fitSessionResponse(makeDetail());
    expect(byteLength(JSON.stringify(withoutPending))).toBeLessThanOrEqual(
      SESSION_RESPONSE_BUDGET_BYTES,
    );
    expect(withoutPending.pending).toBeUndefined();
    expect(withoutPending.session.systemPrompt).toHaveLength(4000);
    expect(withoutPending.session.todos.length).toBeLessThan(200);

    const withPending = fitSessionResponse(makeDetail(), { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(withPending))).toBeLessThanOrEqual(
      SESSION_RESPONSE_BUDGET_BYTES,
    );
    expect(withPending.pending).toEqual({ approvals: [], questions: [] });
    expect(withPending.session.systemPrompt).toHaveLength(4000);
  });
});
