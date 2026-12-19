import { afterEach, describe, expect, it } from 'vitest';
import {
  SESSION_RESPONSE_BUDGET_BYTES,
  fitSessionList,
  fitSessionResponse,
} from '@/lib/session-response';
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

describe('fitSessionResponse closed budget', () => {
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

  it('bounds a 3.9 MB stats.model with no messages', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      stats: { ...baseDetail().stats, model: 'm'.repeat(3_900_000) },
    });
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.stats.model).toHaveLength(120);
  });

  it('projects stats to known fields in detail and list fitting', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      stats: { ...baseDetail().stats, model: 'm1', junk: 'x'.repeat(100_000) } as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(fitted.session.stats.model).toBe('m1');
    expect(fitted.session.stats).not.toHaveProperty('junk');

    const summary = {
      ...baseDetail(),
      messages: undefined,
      todos: undefined,
      systemPrompt: undefined,
      stats: { ...baseDetail().stats, junk: 'y'.repeat(100_000) },
    } as never;
    const listed = fitSessionList([summary]);
    expect(listed[0]!.stats).not.toHaveProperty('junk');
  });

  it('redacts title and system prompt on copies without mutating the input', () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const secret = 'storedtitlesecret99';
    const detail = baseDetail({
      title: `plan ${secret} now`,
      systemPrompt: `prompt ${secret} password=hunter2hunter2`,
    });
    const fitted = fitSessionResponse(detail, undefined, 0, [secret]);
    expect(fitted.session.title).toBe('plan [redacted] now');
    expect(fitted.session.systemPrompt).toBe('prompt [redacted] password=[redacted]');
    expect(detail.title).toBe(`plan ${secret} now`);
    expect(detail.systemPrompt).toBe(`prompt ${secret} password=hunter2hunter2`);

    const summary = {
      ...baseDetail(),
      title: `plan ${secret} now`,
      messages: undefined,
      todos: undefined,
      systemPrompt: undefined,
    } as never;
    const listed = fitSessionList([summary], [secret]);
    expect(listed[0]!.title).toBe('plan [redacted] now');
    expect((summary as { title: string }).title).toBe(`plan ${secret} now`);
    // Without secrets the legacy paths keep their previous references.
    expect(fitSessionList([summary])[0]).toBe(summary);
    expect(fitSessionResponse(detail).session).toBe(detail);
  });

  it('caps pending counts and truncates pending strings', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail();
    const approvals = Array.from({ length: 30 }, (_, i) => ({
      callId: `a-${i}`,
      tool: 'write_file',
      args: { content: 'x'.repeat(100_000) },
      reason: 'confirm',
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const questions = Array.from({ length: 30 }, (_, i) => ({
      callId: `q-${i}`,
      question: 'q'.repeat(50_000),
      options: i === 29 ? undefined : ['o'.repeat(50_000)],
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const fitted = fitSessionResponse(detail, {
      approvals: approvals as never,
      questions: questions as never,
    });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.pending?.approvals.length).toBeLessThanOrEqual(20);
    expect(fitted.pending?.questions.length).toBeLessThanOrEqual(20);
    expect(fitted.pending?.questions[0]?.question.length).toBeLessThanOrEqual(4_000);
  });

  it('bounds oversized todo count and text with no messages', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      todos: Array.from({ length: 5_000 }, (_, i) => ({
        id: `todo-${i}`,
        content: 't'.repeat(2_000),
        status: 'pending' as const,
      })),
    });
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.todos.length).toBeLessThanOrEqual(200);
    expect(fitted.pending).toEqual({ approvals: [], questions: [] });
  });

  it('hard-truncates a single 5 MB newest message into budget', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'x'.repeat(5_000_000),
          meta: { junk: 'j'.repeat(500_000) } as never,
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(1);
    expect(fitted.session.messages[0]!.content).toContain('[truncated]');
    expect(fitted.session.messages[0]!.meta).not.toHaveProperty('junk');
  });

  it('stops after omitting images when that alone fits', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'user',
          content: 'keep me',
          meta: { images: [{ mediaType: 'image/png', data: 'a'.repeat(4_500_000) }] },
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages[0]!.content).toBe('keep me');
    expect(fitted.session.messages[0]!.meta.images).toBeUndefined();
  });

  it('truncates oldest tool payloads first and spares the newest', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const call = (id: string, size: number) => ({
      id,
      messageId: 'm',
      tool: 'bash',
      args: { command: 'echo' },
      status: 'success',
      result: 'r'.repeat(size),
      data: { nested: ['n'.repeat(size)] },
      durationMs: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-old',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'old',
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [call('c-old', 2_500_000)],
          // oldest payloads total ~5 MB; capping them alone must fit
        },
        {
          id: 'm-new',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'new',
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [call('c-new', 500_000)],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages[0]!.toolCalls[0]!.result).toHaveLength(4_000);
    expect(fitted.session.messages[1]!.toolCalls[0]!.result).toHaveLength(500_000);
  });

  it('drops oldest messages when every string is already capped', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: Array.from({ length: 1_500 }, (_, i) => ({
        id: `m-${i}`,
        sessionId: 'detail-1',
        role: 'assistant',
        content: 'c'.repeat(3_000),
        meta: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        toolCalls: [],
      })) as never,
    });
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages.length).toBeLessThanOrEqual(500);
    expect(fitted.session.messages[fitted.session.messages.length - 1]!.id).toBe('m-1499');
  });

  it('truncates todo text when count fits but text does not', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      todos: Array.from({ length: 100 }, (_, i) => ({
        id: `todo-${i}`,
        content: 't'.repeat(50_000),
        status: 'pending' as const,
      })),
    });
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.todos.length).toBe(100);
    expect(
      Math.max(...fitted.session.todos.map((todo) => todo.content.length)),
    ).toBeLessThanOrEqual(4_000);
  });

  it('hard-truncates newest tool args with many keys into budget', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const args: Record<string, unknown> = {};
    for (let i = 0; i < 2_000; i += 1) {
      if (i % 4 === 0) args[`k${i}`] = ['v'.repeat(3_000)];
      else if (i % 4 === 1) args[`k${i}`] = { deep: 'v'.repeat(3_000) };
      else args[`k${i}`] = 'v'.repeat(3_000);
    }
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
              args,
              status: 'success',
              result: null,
              data: 'd'.repeat(3_000_000),
              durationMs: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(1);
  });

  it('falls back to the terminal shell for oversized pending args alone', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const args: Record<string, string> = {};
    for (let i = 0; i < 2_000; i += 1) args[`k${i}`] = 'v'.repeat(3_000);
    const fitted = fitSessionResponse(baseDetail(), {
      approvals: [
        {
          callId: 'a-1',
          tool: 'write_file',
          args,
          reason: 'confirm',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ] as never,
      questions: [],
    });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.pending).toEqual({ approvals: [], questions: [] });
    expect(fitted.session.messages).toEqual([]);
  });

  it('preserves sixty tool calls when the detail already fits', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'small',
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: Array.from({ length: 60 }, (_, i) => ({
            id: `c-${i}`,
            messageId: 'm-1',
            tool: 'bash',
            args: {},
            status: 'success',
            result: 'ok',
            durationMs: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          })),
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(fitted.session.messages[0]!.toolCalls).toHaveLength(60);
  });

  it('caps tool calls to the newest fifty only while over budget', () => {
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
          toolCalls: Array.from({ length: 60 }, (_, i) => ({
            id: `c-${i}`,
            messageId: 'm-1',
            tool: 'bash',
            args: {},
            status: 'success',
            result: 'r'.repeat(100_000),
            durationMs: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          })),
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages[0]!.toolCalls).toHaveLength(50);
    expect(fitted.session.messages[0]!.toolCalls[0]!.id).toBe('c-10');
  });

  it('middle-truncates tool results preserving the tail in step 2', () => {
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
              tool: 'bash',
              args: { command: 'echo' },
              status: 'success',
              result: `${'r'.repeat(2_000_000)}TOOLTAIL`,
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
    const result = fitted.session.messages[0]!.toolCalls[0]!.result as string;
    expect(result).toContain('[truncated]');
    expect(result.endsWith('TOOLTAIL')).toBe(true);
  });

  it('never splits a surrogate pair at a cap boundary', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: `${'a'.repeat(3_999)}${'😀'.repeat(2_000)}`,
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
        {
          id: 'm-2',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'b'.repeat(4_500_000),
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    const content = fitted.session.messages[0]!.content;
    expect(content.length).toBeLessThanOrEqual(4_000);
    expect(content).toContain('[truncated]');
    expect(content).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
  });

  it('enforces schema maxima even when the detail already fits', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      systemPrompt: 's'.repeat(25_000),
      stats: { ...baseDetail().stats, providerId: 'p'.repeat(100) },
    });
    const fitted = fitSessionResponse(detail);
    expect(fitted.session.systemPrompt).toHaveLength(20_000);
    expect(fitted.session.stats.providerId).toHaveLength(60);
  });

  it('stops after omitting images when that alone fits', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'user',
          content: 'keep me',
          meta: { images: [{ mediaType: 'image/png', data: 'a'.repeat(4_500_000) }] },
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages[0]!.content).toBe('keep me');
    expect(fitted.session.messages[0]!.meta.images).toBeUndefined();
    expect(fitted.pending).toEqual({ approvals: [], questions: [] });
  });

  it('truncates tool payloads including string data, preserving pending', () => {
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
              tool: 'bash',
              args: { command: 'echo' },
              status: 'success',
              result: 'r'.repeat(2_500_000),
              data: 'd'.repeat(2_500_000),
              durationMs: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    const call = fitted.session.messages[0]!.toolCalls[0]!;
    expect(call.result).toHaveLength(4_000);
    expect(call.data).toHaveLength(4_000);
    expect(fitted.pending).toEqual({ approvals: [], questions: [] });
  });

  it('middle-truncates message content in the generic cap step', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: `${'a'.repeat(2_500_000)}ENDMARKER`,
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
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
    const fitted = fitSessionResponse(detail, { approvals: [], questions: [] });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages[0]!.content).toContain('[truncated]');
    expect(fitted.session.messages[0]!.content.endsWith('ENDMARKER')).toBe(true);
  });

  it('truncates systemPrompt at the todo step when still over', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      systemPrompt: 's'.repeat(20_000),
      todos: Array.from({ length: 200 }, (_, i) => ({
        id: `todo-${i}`,
        content: 't'.repeat(4_000),
        status: 'pending' as const,
      })),
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'c'.repeat(3_000),
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: Array.from({ length: 50 }, (_, i) => ({
            id: `c-${i}`,
            messageId: 'm-1',
            tool: 'write_file',
            args: Object.fromEntries(
              Array.from({ length: 50 }, (_, k) => [`k${k}`, 'a'.repeat(4_000)]),
            ),
            status: 'success',
            result: 'ok',
            data: '',
            durationMs: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          })),
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toHaveLength(1);
    expect(fitted.session.todos).toHaveLength(1);
    expect(fitted.session.systemPrompt).toHaveLength(4_000);
  });

  it('reaches the terminal shell when known meta alone blows the budget', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const usage: Record<string, string> = {};
    for (let i = 0; i < 2_000; i += 1) usage[`k${i}`] = 'u'.repeat(3_000);
    const detail = baseDetail({
      systemPrompt: 's'.repeat(20_000),
      messages: [
        {
          id: 'm-1',
          sessionId: 'detail-1',
          role: 'assistant',
          content: 'c'.repeat(3_000),
          meta: { usage, junk: 'j'.repeat(500_000) },
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail, {
      approvals: [
        {
          callId: 'a-1',
          tool: 'bash',
          args: { command: 'echo hi' },
          reason: 'confirm',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ] as never,
      questions: [],
    });
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toEqual([]);
    expect(fitted.session.todos).toEqual([]);
    expect(fitted.pending).toEqual({ approvals: [], questions: [] });
  });

  it('falls back to the shell for a string-typed tool args payload', () => {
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
              tool: 'bash',
              args: 'a'.repeat(5_000_000),
              status: 'success',
              result: 'done',
              durationMs: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ] as never,
    });
    const fitted = fitSessionResponse(detail);
    expect(byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(SESSION_RESPONSE_BUDGET_BYTES);
    expect(fitted.session.messages).toEqual([]);
  });

  it('slices summary stats strings in the list fitter', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const summary = {
      ...baseDetail(),
      messages: undefined,
      todos: undefined,
      systemPrompt: undefined,
      stats: {
        ...baseDetail().stats,
        model: 'm'.repeat(200),
        providerId: 'p'.repeat(100),
      },
    } as never;
    const fitted = fitSessionList([summary]);
    expect(fitted[0]!.stats.model).toHaveLength(120);
    expect(fitted[0]!.stats.providerId).toHaveLength(60);
  });

  it('returns the input untouched without the predicate', () => {
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
    const detail = baseDetail({
      stats: { ...baseDetail().stats, model: 'm'.repeat(3_900_000) },
    });
    const fitted = fitSessionResponse(detail);
    expect(fitted.session).toBe(detail);
  });

  it('drops oldest summaries when the list alone exceeds budget', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const summaries = Array.from({ length: 20_000 }, (_, i) => ({
      ...baseDetail({ id: `s-${i}`, title: 't'.repeat(100) }),
      messages: undefined,
      todos: undefined,
      systemPrompt: undefined,
    })) as never[];
    const fitted = fitSessionList(summaries as never);
    expect(byteLength(JSON.stringify({ sessions: fitted }))).toBeLessThanOrEqual(
      SESSION_RESPONSE_BUDGET_BYTES,
    );
    expect(fitted.length).toBeLessThan(20_000);
    expect(fitted[0]!.id).toBe('s-0');
  });

  it('never leaves a lone surrogate at a schema slice boundary', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production' });
    const detail = baseDetail({
      title: `${'a'.repeat(199)}${'😀'.repeat(100)}`,
    });
    const fitted = fitSessionResponse(detail);
    expect(fitted.session.title).toHaveLength(199);
    expect(fitted.session.title).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});
