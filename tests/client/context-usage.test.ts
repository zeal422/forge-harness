import { describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCallRecord } from '@/lib/types';
import {
  computeContextUsage,
  toolResultHistoryText,
  type ContextUsageCategory,
} from '@/lib/client/context-usage';
import { historyChars } from '@/lib/agent/compaction';
import { historyFromMessages } from '@/lib/agent/history';
import { DEFAULT_MAX_HISTORY_CHARS, estimateCharsToTokens } from '@/lib/utils';
import { panelShiftFor } from '@/components/context-meter';

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    sessionId: 's1',
    role: 'assistant',
    content: '',
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
    ...overrides,
  };
}

function toolCall(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: 'c1',
    toolCallInstanceId: 'c1',
    messageId: 'm1',
    tool: 'bash',
    args: { command: 'ls' },
    status: 'success',
    result: null,
    data: null,
    durationMs: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function category(usage: ReturnType<typeof computeContextUsage>, key: ContextUsageCategory['key']) {
  return usage.categories.find((item) => item.key === key)!;
}

describe('computeContextUsage', () => {
  it('returns zeros for an empty transcript with a known history budget', () => {
    const usage = computeContextUsage([], 128_000);
    expect(usage.estimatedChars).toBe(0);
    expect(usage.estimatedTokens).toBe(0);
    expect(usage.historyBudgetChars).toBe(DEFAULT_MAX_HISTORY_CHARS);
    expect(usage.historyBudgetTokens).toBe(estimateCharsToTokens(DEFAULT_MAX_HISTORY_CHARS));
    expect(usage.history).toEqual({
      percent: 0,
      visualPercent: 0,
      status: 'normal',
      remainingTokens: usage.historyBudgetTokens,
    });
    expect(usage.model?.percent).toBe(0);
    expect(usage.categories.map((item) => item.tokens)).toEqual([0, 0, 0, 0]);
  });

  it('counts user and assistant content and skips stored system messages', () => {
    const usage = computeContextUsage(
      [
        message({ id: 'u1', role: 'user', content: '12345678' }),
        message({ id: 'a1', role: 'assistant', content: '1234' }),
        message({ id: 's1', role: 'system', content: 'stored system text that never sends' }),
      ],
      null,
    );
    expect(category(usage, 'user')).toMatchObject({ chars: 8, tokens: 2, label: 'User messages' });
    expect(category(usage, 'assistant')).toMatchObject({ chars: 4, tokens: 1 });
    expect(usage.estimatedChars).toBe(12);
    expect(usage.estimatedTokens).toBe(3);
  });

  it('counts tool name plus stringified args and result text, never call data', () => {
    const usage = computeContextUsage(
      [
        message({
          toolCalls: [
            toolCall({
              tool: 'read_file',
              args: { path: 'a.txt' },
              result: 'file body',
              data: 'a long UI-only payload that must not count '.repeat(20),
            }),
          ],
        }),
      ],
      null,
    );
    const argsChars = JSON.stringify({ path: 'a.txt' }).length;
    expect(category(usage, 'toolCalls').chars).toBe('read_file'.length + argsChars);
    expect(category(usage, 'toolResults').chars).toBe('file body'.length);
  });

  it('ignores tool calls on non-assistant messages like history rebuild', () => {
    const usage = computeContextUsage(
      [
        message({
          role: 'user',
          content: 'hi',
          toolCalls: [toolCall({ result: 'should not count' })],
        }),
      ],
      null,
    );
    expect(category(usage, 'toolCalls').chars).toBe(0);
    expect(category(usage, 'toolResults').chars).toBe(0);
    expect(usage.estimatedChars).toBe(2);
  });

  it('mirrors the history rebuild fallback result strings', () => {
    expect(toolResultHistoryText({ result: 'done', status: 'success' })).toBe('done');
    // Empty string is a recorded result, not a fallback trigger (?? semantics).
    expect(toolResultHistoryText({ result: '', status: 'error' })).toBe('');
    expect(toolResultHistoryText({ result: null, status: 'interrupted' })).toBe(
      'Interrupted: this tool did not finish.',
    );
    expect(toolResultHistoryText({ result: null, status: 'running' })).toBe('No result recorded.');
    const usage = computeContextUsage(
      [
        message({
          toolCalls: [
            toolCall({ id: 'c1', toolCallInstanceId: 'c1', status: 'interrupted', result: null }),
            toolCall({ id: 'c2', toolCallInstanceId: 'c2', status: 'error', result: null }),
          ],
        }),
      ],
      null,
    );
    expect(category(usage, 'toolResults').chars).toBe(
      'Interrupted: this tool did not finish.'.length + 'No result recorded.'.length,
    );
  });

  it('sums breakdown rows exactly to the total', () => {
    const usage = computeContextUsage(
      [
        message({ id: 'u1', role: 'user', content: 'abc' }),
        message({
          id: 'a1',
          role: 'assistant',
          content: 'de',
          toolCalls: [toolCall({ result: 'fghi' })],
        }),
      ],
      null,
    );
    const rowSum = usage.categories.reduce((sum, item) => sum + item.tokens, 0);
    expect(rowSum).toBe(usage.estimatedTokens);
    expect(usage.estimatedTokens).toBe(8);
  });

  it.each([
    [69, 'normal'],
    [70, 'warn'],
    [89, 'warn'],
    [90, 'danger'],
  ] as const)('maps %d%% of the history budget to status %s', (percent, status) => {
    // Budget is 40,000 tokens, so percent maps to tokens = percent * 400.
    const chars = percent * 400 * 4;
    const usage = computeContextUsage(
      [message({ role: 'user', content: 'x'.repeat(chars) })],
      null,
    );
    expect(usage.history.percent).toBe(percent);
    expect(usage.history.status).toBe(status);
  });

  it('keeps raw percent honest above 100 while the visual percent caps', () => {
    const usage = computeContextUsage(
      [message({ role: 'user', content: 'x'.repeat(200_000) })],
      10_000,
    );
    expect(usage.history.percent).toBe(125);
    expect(usage.history.visualPercent).toBe(100);
    expect(usage.history.status).toBe('danger');
    expect(usage.history.remainingTokens).toBe(-10_000);
    expect(usage.model?.percent).toBe(500);
    expect(usage.model?.visualPercent).toBe(100);
    expect(usage.model?.remainingTokens).toBe(-40_000);
  });

  it('returns a null model share when the window is unknown', () => {
    const usage = computeContextUsage(
      [message({ role: 'user', content: 'x'.repeat(1_000) })],
      null,
    );
    expect(usage.limitTokens).toBeNull();
    expect(usage.model).toBeNull();
    expect(usage.history.percent).toBeGreaterThan(0);
  });

  it('matches historyChars of the rebuilt history for visible fixtures', () => {
    const fixture = [
      message({ id: 'u1', role: 'user', content: 'Please read the file.' }),
      message({
        id: 'a1',
        role: 'assistant',
        content: 'Reading it now.',
        toolCalls: [
          toolCall({
            id: 'c1',
            toolCallInstanceId: 'c1',
            tool: 'read_file',
            args: { path: 'notes.txt' },
            result: 'note body',
          }),
          toolCall({
            id: 'c2',
            toolCallInstanceId: 'c2',
            tool: 'bash',
            args: { command: 'bun run verify' },
            status: 'interrupted',
            result: null,
          }),
        ],
      }),
      message({ id: 'u2', role: 'user', content: 'Thanks.' }),
      message({ id: 'a2', role: 'assistant', content: 'Done.' }),
    ];
    const usage = computeContextUsage(fixture, 128_000);
    expect(usage.estimatedChars).toBe(historyChars(historyFromMessages(fixture)));
  });

  it('matches historyChars when a stored summary follows earlier messages', () => {
    // History rebuild replays every stored message; compaction removes
    // pre-summary rows from the store, so stored fixtures never contain
    // dropped history in real sessions.
    const fixture = [
      message({ id: 'u1', role: 'user', content: 'old pre-summary content that was dropped' }),
      message({
        id: 'u2',
        role: 'user',
        content: '<context-summary>\nEarlier work: stuff.\n</context-summary>',
      }),
      message({ id: 'a1', role: 'assistant', content: 'Continuing.' }),
    ];
    const usage = computeContextUsage(fixture, null);
    expect(usage.estimatedChars).toBe(historyChars(historyFromMessages(fixture)));
  });
});

describe('panelShiftFor', () => {
  it('returns 0 when the panel fits from the trigger position', () => {
    expect(panelShiftFor(17, 390)).toBe(0);
    expect(panelShiftFor(64, 1440)).toBe(0);
  });

  it('shifts left by the overflow when the trigger is near the right edge', () => {
    // 600 + 320 panel = 920 against a 704px right limit at 720 viewport.
    expect(panelShiftFor(600, 720)).toBe(216);
  });

  it('uses the viewport-capped panel width on narrow screens', () => {
    // Panel width caps at min(320, 390 - 32) = 320; 17 + 320 fits within
    // the 390 - 16 = 374 right limit, but 100 + 320 overflows it by 46.
    expect(panelShiftFor(17, 390)).toBe(0);
    expect(panelShiftFor(100, 390)).toBe(46);
  });
});
