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

describe('schema maxima slicing of project identity fields', () => {
  it('caps an over-long detail projectId and workspacePath on the Vercel fit path', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      projectId: 'p'.repeat(300),
      workspacePath: `/work/${'x'.repeat(6000)}`,
      messages: [plainMessage(1, 'small')],
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(fitted.session.projectId).toHaveLength(128);
    expect(fitted.session.projectId).toBe('p'.repeat(128));
    expect(fitted.session.workspacePath).toHaveLength(4096);
    expect(fitted.session.workspacePath!.startsWith('/work/')).toBe(true);
  });

  it('keeps null detail projectId and workspacePath null through the fit', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      projectId: null,
      workspacePath: null,
      messages: [plainMessage(1, 'small')],
    } as never);
    const fitted = fitSessionResponse(detail);
    expect(fitted.session.projectId).toBeNull();
    expect(fitted.session.workspacePath).toBeNull();
  });

  it('caps an over-long list summary projectId and workspacePath', async () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const { fitSessionList } = await import('@/lib/session-response');
    const summary = {
      ...baseDetail(),
      projectId: 'q'.repeat(300),
      workspacePath: `/w/${'y'.repeat(6000)}`,
      messages: undefined,
      todos: undefined,
      systemPrompt: undefined,
    } as never;
    const listed = fitSessionList([summary]);
    expect(listed[0]!.projectId).toBe('q'.repeat(128));
    expect(listed[0]!.workspacePath).toHaveLength(4096);
  });
});
