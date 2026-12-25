import { afterEach, describe, expect, it } from 'vitest';
import {
  baseDetail,
  byteLength,
  restoreSessionResponseEnv,
  setEnv,
} from './helpers/session-response-fixture';
import { SESSION_RESPONSE_BUDGET_BYTES, fitSessionResponse } from '@/lib/session-response';

afterEach(() => {
  restoreSessionResponseEnv();
});

describe('fitSessionResponse count caps and delta drops', () => {
  it('preserves an under-budget session above the count caps', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 600 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'assistant',
        content: 'c'.repeat(400),
        meta: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [],
      })),
      todos: Array.from({ length: 300 }, (_, i) => ({
        id: `todo-${i}`,
        content: 't'.repeat(100),
        status: 'pending' as const,
      })),
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(600);
    expect(fitted.session.messages[0]!.id).toBe('m-0');
    expect(fitted.session.todos).toHaveLength(300);
    expect(fitted.session.todos[0]!.id).toBe('todo-0');
  });

  it('bounds 600 long messages and 300 long todos by the count caps while over budget', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const longMessages = baseDetail({
      messages: Array.from({ length: 600 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'assistant',
        content: 'c'.repeat(7_000),
        meta: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [],
      })),
    } as never);
    const fittedMessages = fitSessionResponse(longMessages);
    expect(byteLength(JSON.stringify(fittedMessages))).toBeLessThanOrEqual(
      SESSION_RESPONSE_BUDGET_BYTES,
    );
    expect(fittedMessages.session.messages).toHaveLength(500);
    expect(fittedMessages.session.messages[0]!.id).toBe('m-100');

    const longTodos = baseDetail({
      todos: Array.from({ length: 300 }, (_, i) => ({
        id: `todo-${i}`,
        content: 't'.repeat(15_000),
        status: 'pending' as const,
      })),
    });
    const fittedTodos = fitSessionResponse(longTodos);
    expect(byteLength(JSON.stringify(fittedTodos))).toBeLessThanOrEqual(
      SESSION_RESPONSE_BUDGET_BYTES,
    );
    expect(fittedTodos.session.todos).toHaveLength(200);
    expect(fittedTodos.session.todos[0]!.id).toBe('todo-100');
  });

  it('omits images before applying the count caps', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 600 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'user',
        content: 'c'.repeat(7_000),
        meta: { images: [{ mediaType: 'image/png', data: 'aGVsbG8=' }] },
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [],
      })),
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(500);
    expect(fitted.session.messages[0]!.id).toBe('m-100');
    expect(fitted.session.messages[0]!.meta.images).toBeUndefined();
  });

  it('keeps every message when one oversized image alone blows the budget', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 600 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'user',
        content: 'hi',
        meta:
          i === 599 ? { images: [{ mediaType: 'image/png', data: 'a'.repeat(5_000_000) }] } : {},
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [],
      })),
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(600);
    expect(fitted.session.messages[0]!.id).toBe('m-0');
    expect(fitted.session.messages[599]!.meta.images).toBeUndefined();
  });

  it('caps a 10000-message session at the newest 500', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 10_000 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'assistant',
        content: 'c'.repeat(400),
        meta: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [],
      })),
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(500);
    expect(fitted.session.messages[0]!.id).toBe('m-9500');
    expect(fitted.session.messages[fitted.session.messages.length - 1]!.id).toBe('m-9999');
  });

  it('drops oldest messages by byte delta when string caps cannot fit', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 500 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'assistant',
        content: 'c'.repeat(4_000),
        meta: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [
          {
            id: `c-${i}`,
            messageId: `m-${i}`,
            tool: 'bash',
            args: {},
            status: 'success',
            result: 'r'.repeat(4_000),
            data: '',
            durationMs: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      })),
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages.length).toBeLessThan(500);
    expect(fitted.session.messages[0]!.id).toBe(`m-${500 - fitted.session.messages.length}`);
    expect(fitted.session.messages[fitted.session.messages.length - 1]!.id).toBe('m-499');
  });

  it('middle-truncates tool args preserving the tail in step 2', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'go',
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [
            {
              id: 'c-1',
              messageId: 'm-1',
              tool: 'write_file',
              args: { content: `${'a'.repeat(2_000_000)}ARGTAIL` },
              status: 'success',
              result: 'ok',
              durationMs: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
        {
          id: 'm-2',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'b'.repeat(2_500_000),
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    const args = fitted.session.messages[0]!.toolCalls[0]!.args as { content: string };
    expect(args.content).toContain('[truncated]');
    expect(args.content.endsWith('ARGTAIL')).toBe(true);
  });
});
