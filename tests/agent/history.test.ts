import { describe, expect, it } from 'vitest';
import {
  dropSecretThinkingBlocks,
  historyFromMessages,
  providerSafeToolIds,
} from '@/lib/agent/history';
import type { ChatMessage } from '@/lib/types';

function callRecord(
  overrides: Partial<ChatMessage['toolCalls'][number]> = {},
): ChatMessage['toolCalls'][number] {
  return {
    id: 'x',
    toolCallInstanceId: overrides.toolCallInstanceId ?? overrides.id ?? 'x',
    messageId: 'm1',
    tool: 'bash',
    args: { command: 'ls' },
    status: 'success',
    result: 'ok',
    data: null,
    durationMs: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    sessionId: 's1',
    role: 'assistant',
    content: '',
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
    ...overrides,
  } as ChatMessage;
}

describe('historyFromMessages', () => {
  it('correlates duplicate provider call ids by their stored row ids', () => {
    // A provider emitting the same call id twice persists the second row
    // under a suffixed id; reconstruction must keep each result matched
    // to its own call on both sides of the history.
    const history = historyFromMessages([
      message({
        content: 'working',
        toolCalls: [
          {
            id: 'x',
            toolCallInstanceId: 'x',
            messageId: 'm1',
            tool: 'bash',
            args: { command: 'one' },
            status: 'success',
            result: 'result-one',
            data: null,
            durationMs: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'x#2',
            toolCallInstanceId: 'x#2',
            messageId: 'm1',
            tool: 'bash',
            args: { command: 'two' },
            status: 'success',
            result: 'result-two',
            data: null,
            durationMs: null,
            createdAt: '2026-01-01T00:00:00.001Z',
            updatedAt: '2026-01-01T00:00:00.001Z',
          },
        ],
      }),
    ]);
    expect(history).toHaveLength(3);
    expect(history[0]).toMatchObject({
      role: 'assistant',
      toolCalls: [
        { id: 'x', arguments: '{"command":"one"}' },
        { id: 'x_2', arguments: '{"command":"two"}' },
      ],
    });
    expect(history[1]).toMatchObject({ role: 'tool', toolCallId: 'x', content: 'result-one' });
    expect(history[2]).toMatchObject({ role: 'tool', toolCallId: 'x_2', content: 'result-two' });
  });

  it('redacts stored calls and context summaries when secrets are supplied', () => {
    const secret = 'historyrebuildsecret1';
    const messages = [
      message({
        id: 'u1',
        role: 'user',
        content: `<context-summary>\nsummary ${secret}\n</context-summary>`,
      }),
      message({
        id: 'a1',
        content: 'working',
        toolCalls: [
          callRecord({
            id: 'bash-1',
            tool: 'bash',
            args: { command: `echo ${secret}` },
            result: `ran ${secret}`,
          }),
          callRecord({
            id: 'read-plain',
            tool: 'read_file',
            args: { path: 'notes.txt' },
            result: `plain ${secret}`,
            data: { path: 'notes.txt', content: secret },
          }),
          callRecord({
            id: 'read-cred',
            tool: 'read_file',
            args: { path: '.env' },
            result: `cred ${secret}`,
            data: { path: '.env', content: secret },
          }),
        ],
      }),
    ];
    const history = historyFromMessages(messages, [secret]);
    const serialized = JSON.stringify(history);
    // Only the exempt ordinary read keeps the secret in its result.
    expect(serialized).not.toContain(`ran ${secret}`);
    expect(serialized).not.toContain(`cred ${secret}`);
    expect(serialized).not.toContain(`summary ${secret}`);
    expect(serialized).not.toContain(`echo ${secret}`);
    expect(serialized).toContain(`plain ${secret}`);
    expect(serialized).toContain('[redacted]');
    // Stored rows are untouched.
    expect(JSON.stringify(messages)).toContain(secret);
  });

  it('drops empty assistant messages with no tool calls', () => {
    const history = historyFromMessages([
      message({ id: 'm1', content: '   ' }),
      message({ id: 'm2', content: 'kept' }),
    ]);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ role: 'assistant', content: 'kept' });
  });
  it('redacts ordinary bodies and masks only assistant/context tails', () => {
    const secret = 'historytailsecret99';
    const messages = [
      message({ id: 'u1', role: 'user', content: `use ${secret} http://redis:6379` }),
      message({ id: 'a1', role: 'assistant', content: 'note https://user:1234' }),
      message({
        id: 'u2',
        role: 'user',
        content: '<context-summary>\nnote https://user:1234\n</context-summary>',
      }),
    ];
    const history = historyFromMessages(messages, [secret]);
    expect(history[0]!.content).not.toContain(secret);
    expect(history[0]!.content).toContain('http://redis:6379');
    expect(history[1]!.content).toBe('note [redacted]');
    expect(history[2]!.content).toContain('note [redacted]');
    expect(JSON.stringify(messages)).toContain('https://user:1234');
  });

  it('remaps colliding normalized provider ids deterministically', () => {
    const history = historyFromMessages([
      message({
        content: 'working',
        toolCalls: [
          callRecord({ id: 'x', result: 'one' }),
          callRecord({ id: 'x#2', result: 'two' }),
          callRecord({ id: 'x_2', result: 'three' }),
        ],
      }),
    ]);
    const assistant = history[0]!;
    const ids = assistant.toolCalls!.map((call) => call.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).toEqual(['x', 'x_2', 'x_2_2']);
    expect(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id))).toBe(true);
    expect(history.slice(1).map((entry) => entry.toolCallId)).toEqual(ids);
    expect(history.slice(1).map((entry) => entry.content)).toEqual(['one', 'two', 'three']);
  });
  it('falls back to call for empty instance ids and records missing results', () => {
    const legacy = callRecord({ id: '', toolCallInstanceId: '', result: null, status: 'success' });
    const history = historyFromMessages([message({ content: 'x', toolCalls: [legacy] })]);
    expect(history[0]!.toolCalls![0]!.id).toBe('call');
    expect(history[1]!.content).toBe('No result recorded.');
  });

  it('uses the row id when a legacy record lacks toolCallInstanceId', () => {
    const legacy = { ...callRecord({ id: 'legacy-1' }) } as Record<string, unknown>;
    delete legacy.toolCallInstanceId;
    const history = historyFromMessages([message({ content: 'x', toolCalls: [legacy as never] })]);
    expect(history[0]!.toolCalls![0]!.id).toBe('legacy-1');
    expect(history[1]!.toolCallId).toBe('legacy-1');
  });

  it('restores persisted reasoning onto assistant history, including reasoning-only turns', () => {
    const history = historyFromMessages([
      message({
        content: '',
        meta: { reasoningContent: 'because ls' },
        toolCalls: [callRecord({ id: 'c1', result: 'ok' })],
      }),
      message({ id: 'm2', content: '', meta: { reasoningContent: 'quiet thought' } }),
    ]);
    expect(history[0]).toMatchObject({ role: 'assistant', reasoningContent: 'because ls' });
    expect(history[0]!.toolCalls).toHaveLength(1);
    expect(history[1]).toMatchObject({ role: 'tool', toolCallId: 'c1', content: 'ok' });
    expect(history[2]).toMatchObject({
      role: 'assistant',
      content: '',
      reasoningContent: 'quiet thought',
    });
  });

  it('redacts stored reasoning on secrets-aware rebuilds', () => {
    const secret = 'historyrebuildsecret99';
    const history = historyFromMessages(
      [message({ content: 'x', meta: { reasoningContent: `plan ${secret} plan` } })],
      [secret],
    );
    expect(history[0]!.reasoningContent).toContain('[redacted]');
    expect(history[0]!.reasoningContent).not.toContain(secret);
  });

  it('restores thinking blocks verbatim, including thinking-only turns', () => {
    const blocks = [
      {
        type: 'thinking' as const,
        thinking: 'plan hard',
        signature: 'sig-abc',
        afterBlocks: 0,
        prefixHash: 'hashvalue123',
      },
      { type: 'thinking' as const, thinking: '', signature: 'onlysig', afterBlocks: 1 },
    ];
    const history = historyFromMessages(
      [
        message({ content: '', meta: { thinkingBlocks: blocks } }),
        message({ id: 'm2', content: 'done' }),
      ],
      ['plan hard'],
    );
    // A secret matching any block drops the whole set: editing a signed
    // block would break its signature, and the empty turn then vanishes.
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ role: 'assistant', content: 'done' });
    expect(JSON.stringify(history)).not.toContain('sig-abc');
    expect(JSON.stringify(history)).not.toContain('onlysig');
  });

  it('preserves thinking blocks verbatim when no configured secret matches', () => {
    const blocks = [
      {
        type: 'thinking' as const,
        thinking: 'plan hard',
        signature: 'sig-abc',
        afterBlocks: 0,
        prefixHash: 'hashvalue123',
      },
      { type: 'thinking' as const, thinking: '', signature: 'onlysig', afterBlocks: 1 },
    ];
    const history = historyFromMessages(
      [
        message({ content: '', meta: { thinkingBlocks: blocks } }),
        message({ id: 'm2', content: 'done' }),
      ],
      ['unrelatedconfiguredsecret99'],
    );
    expect(history[0]!.thinkingBlocks).toEqual(blocks);
    expect(history[1]).toMatchObject({ role: 'assistant', content: 'done' });
  });

  it('drops a thinking set whose clean blocks surround a secret-bearing block', () => {
    const blocks = [
      { type: 'thinking' as const, thinking: 'clean one', signature: 's1', afterBlocks: 0 },
      {
        type: 'redacted_thinking' as const,
        data: 'opaque-historysecret99-blob',
        afterBlocks: 1,
      },
      { type: 'thinking' as const, thinking: 'clean two', signature: 's3', afterBlocks: 2 },
    ];
    const history = historyFromMessages(
      [message({ content: 'working', meta: { thinkingBlocks: blocks } })],
      ['historysecret99'],
    );
    expect(history[0]!.thinkingBlocks).toBeUndefined();
    expect(history[0]).toMatchObject({ role: 'assistant', content: 'working' });
    expect(JSON.stringify(history)).not.toContain('clean one');
    expect(JSON.stringify(history)).not.toContain('historysecret99');
  });

  it('dropSecretThinkingBlocks handles empty inputs and opaque data safely', () => {
    const thinking = [
      { type: 'thinking' as const, thinking: 'plain plan', signature: 's1', afterBlocks: 0 },
    ];
    const redacted = [{ type: 'redacted_thinking' as const, data: 'opaque-blob', afterBlocks: 1 }];
    expect(dropSecretThinkingBlocks([], ['someconfiguredsecret99'])).toEqual([]);
    expect(dropSecretThinkingBlocks(thinking, undefined)).toEqual(thinking);
    expect(dropSecretThinkingBlocks(thinking, [])).toEqual(thinking);
    expect(dropSecretThinkingBlocks(thinking, [''])).toEqual(thinking);
    expect(dropSecretThinkingBlocks(redacted, [''])).toEqual(redacted);
    expect(dropSecretThinkingBlocks(redacted, ['otherconfiguredsecret99'])).toEqual(redacted);
    expect(dropSecretThinkingBlocks(redacted, ['opaque-blob'])).toEqual([]);
    expect(dropSecretThinkingBlocks(thinking, ['configuredsecret99'])).toEqual(thinking);
  });

  it('restores Responses output items in order and redacts readable strings on secrets-aware rebuilds', () => {
    const secret = 'responsessecret99';
    const items = [
      { type: 'reasoning', id: 'rs_1', encrypted_content: `enc-${secret}` },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'bash',
        arguments: `{"command":"ls ${secret}"}`,
        detail: { tags: [`tag ${secret}`], count: 3, nothing: null },
      },
    ];
    const stored = [
      message({
        content: 'working',
        meta: { responsesOutput: items },
        toolCalls: [callRecord({ id: 'call_1', result: 'ok' })],
      }),
    ];
    const plain = historyFromMessages(stored);
    expect(plain[0]!.responsesOutput).toEqual(items);
    const rebuilt = historyFromMessages(stored, [secret]);
    const [reasoning, call] = rebuilt[0]!.responsesOutput!;
    // Opaque encrypted reasoning and ids survive for pairing; readable
    // argument text redacts like a stored tool call.
    expect(reasoning).toMatchObject({ id: 'rs_1', encrypted_content: `enc-${secret}` });
    expect(call).toMatchObject({ call_id: 'call_1', name: 'bash' });
    expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(call)).toContain('[redacted]');
    expect(call!.detail).toMatchObject({ count: 3, nothing: null });
    expect((call!.detail as { tags: string[] }).tags[0]).toContain('[redacted]');
  });

  it('heals unanswered Responses function_calls left by an aborted parallel turn', () => {
    const items = [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' },
      {
        type: 'function_call',
        id: 'fc_a',
        call_id: 'call_A',
        name: 'bash',
        arguments: '{"command":"ls"}',
      },
      {
        type: 'function_call',
        id: 'fc_b',
        call_id: 'call_B',
        name: 'bash',
        arguments: '{"command":"pwd"}',
      },
    ];
    const history = historyFromMessages([
      message({
        content: 'working',
        meta: { responsesOutput: items },
        toolCalls: [callRecord({ id: 'call_A', result: 'file.txt' })],
      }),
    ]);
    const outputs = history.filter((entry) => entry.role === 'tool');
    expect(outputs).toHaveLength(2);
    // The synthesized assistant entry pairs with the synthesized output:
    // every serializer (Responses, Chat Completions, Anthropic) sees both
    // calls answered, with ids aligned in order.
    expect(history[0]!.toolCalls?.map((call) => call.id)).toEqual(['call_A', '0_call_B_missing0']);
    expect(history[0]!.toolCalls?.[1]).toMatchObject({
      name: 'bash',
      arguments: '{"command":"pwd"}',
    });
    expect(outputs.map((entry) => entry.toolCallId)).toEqual(
      history[0]!.toolCalls!.map((call) => call.id),
    );
    expect(outputs[0]).toMatchObject({ toolCallId: 'call_A', content: 'file.txt' });
    expect(outputs[1]).toEqual({
      role: 'tool',
      toolCallId: '0_call_B_missing0',
      name: 'bash',
      content: 'Interrupted: this tool did not finish.',
    });
  });

  it('keeps synthetic ids distinct when two aborted turns reuse the same missing call_id', () => {
    const items1 = [
      { type: 'function_call', id: 'fc_1', call_id: 'call_0', name: 'bash', arguments: '{}' },
    ];
    const items2 = [
      { type: 'function_call', id: 'fc_2', call_id: 'call_0', name: 'bash', arguments: '{}' },
    ];
    const history = historyFromMessages([
      message({
        id: 'm1',
        content: 'one',
        meta: { responsesOutput: items1 },
        toolCalls: [],
      }),
      message({
        id: 'm2',
        content: 'two',
        meta: { responsesOutput: items2 },
        toolCalls: [],
      }),
    ]);
    const assistants = history.filter((entry) => entry.role === 'assistant');
    const assistantIds = assistants.map((entry) => entry.toolCalls![0]!.id);
    const itemIds = assistants.map((entry) => entry.responsesOutput![0]!.call_id);
    const outputIds = history
      .filter((entry) => entry.role === 'tool')
      .map((entry) => entry.toolCallId);
    expect(assistantIds).toEqual(['0_call_0_missing0', '1_call_0_missing0']);
    expect(itemIds).toEqual(assistantIds);
    expect(outputIds).toEqual(assistantIds);
    expect(new Set(assistantIds).size).toBe(2);
    // Stored meta objects are cloned for the rewrite, never mutated.
    expect(items1[0]!.call_id).toBe('call_0');
    expect(items2[0]!.call_id).toBe('call_0');
    expect(assistants[0]!.responsesOutput![0]).not.toBe(items1[0]);
    expect(assistants[1]!.responsesOutput![0]).not.toBe(items2[0]);
  });

  it('heals malformed missing function_call items with safe fallbacks', () => {
    const history = historyFromMessages([
      message({
        content: 'working',
        meta: {
          responsesOutput: [
            { type: 'function_call', call_id: 'call_A', name: 'bash', arguments: '{}' },
            { type: 'function_call' },
          ],
        },
        toolCalls: [callRecord({ id: 'call_A', result: 'r1' })],
      }),
    ]);
    expect(history[0]!.toolCalls?.[1]).toEqual({
      id: '0_call_missing0',
      name: 'unknown',
      arguments: '{}',
    });
    const outputs = history.filter((entry) => entry.role === 'tool');
    expect(outputs[1]).toEqual({
      role: 'tool',
      toolCallId: '0_call_missing0',
      name: 'unknown',
      content: 'Interrupted: this tool did not finish.',
    });
  });

  it('drops malformed responsesOutput items and normalizes malformed function_calls', () => {
    const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' };
    const malformed = [
      null,
      'junk',
      42,
      [],
      {},
      { type: 'bogus', id: 'x' },
      reasoning,
      { type: 'function_call', call_id: 'call_9' },
      { type: 'function_call' },
    ];
    const history = historyFromMessages([
      message({
        content: 'working',
        meta: { responsesOutput: malformed as never },
        toolCalls: [callRecord({ id: 'call_9', result: 'r1' })],
      }),
    ]);
    const rebuilt = history[0]!.responsesOutput!;
    expect(rebuilt).toHaveLength(3);
    expect(rebuilt[0]).toEqual(reasoning);
    expect(rebuilt[1]).toEqual({
      type: 'function_call',
      call_id: 'call_9',
      name: 'bash',
      // Missing item arguments fall back to the stored call's arguments;
      // only the synthesized missing suffix keeps '{}'.
      arguments: '{"command":"ls"}',
    });
    expect(rebuilt[2]).toEqual({
      type: 'function_call',
      call_id: '0_call_missing0',
      name: 'unknown',
      arguments: '{}',
    });
    expect(history[0]!.toolCalls?.map((call) => call.id)).toEqual(['call_9', '0_call_missing0']);
    const outputs = history.filter((entry) => entry.role === 'tool');
    expect(outputs.map((entry) => entry.toolCallId)).toEqual(['call_9', '0_call_missing0']);
    expect(outputs[1]).toMatchObject({ content: 'Interrupted: this tool did not finish.' });
    // Stored meta is untouched by sanitization/normalization.
    expect(malformed).toHaveLength(9);
    expect(malformed[0]).toBeNull();
    expect(malformed[8]).not.toHaveProperty('call_id');
  });

  it('falls back to stored call arguments and redacts them on secrets-aware rebuilds', () => {
    const secret = 'storedargssecret99';
    const history = historyFromMessages(
      [
        message({
          content: 'working',
          meta: {
            responsesOutput: [{ type: 'function_call', call_id: 'call_9' }],
          },
          toolCalls: [
            callRecord({ id: 'call_9', args: { command: `ls ${secret}` }, result: 'ok' }),
          ],
        }),
      ],
      [secret],
    );
    const rebuilt = history[0]!.responsesOutput!;
    expect(rebuilt[0]).toMatchObject({ type: 'function_call', call_id: 'call_9', name: 'bash' });
    expect(JSON.stringify(rebuilt[0])).not.toContain(secret);
    expect(JSON.stringify(rebuilt[0])).toContain('[redacted]');
    expect(history[0]!.toolCalls?.[0]!.arguments).toContain('[redacted]');
  });

  it('remaps duplicate Responses call_ids positionally across turns without mutating stored meta', () => {
    const items1 = [
      { type: 'function_call', id: 'fc_1', call_id: 'call_0', name: 'bash', arguments: '{}' },
    ];
    const items2 = [
      { type: 'function_call', id: 'fc_2', call_id: 'call_0', name: 'bash', arguments: '{}' },
    ];
    const legacyRecord = callRecord({
      id: 'call_0#2',
      toolCallInstanceId: 'call_0#2',
      messageId: 'm2',
      result: 'r2',
    });
    delete (legacyRecord as unknown as Record<string, unknown>).toolCallInstanceId;
    const history = historyFromMessages([
      message({
        id: 'm1',
        content: 'one',
        meta: { responsesOutput: items1 },
        toolCalls: [callRecord({ id: 'call_0', messageId: 'm1', result: 'r1' })],
      }),
      message({
        id: 'm2',
        content: 'two',
        meta: { responsesOutput: items2 },
        toolCalls: [legacyRecord],
      }),
    ]);
    const assistants = history.filter((entry) => entry.role === 'assistant');
    expect(assistants.map((entry) => entry.responsesOutput![0]!.call_id)).toEqual([
      'call_0',
      'call_0_2',
    ]);
    expect(assistants.map((entry) => entry.toolCalls![0]!.id)).toEqual(['call_0', 'call_0_2']);
    expect(
      history.filter((entry) => entry.role === 'tool').map((entry) => entry.toolCallId),
    ).toEqual(['call_0', 'call_0_2']);
    // Stored meta objects are cloned for the rewrite, never mutated.
    expect(items2[0]!.call_id).toBe('call_0');
    expect(assistants[1]!.responsesOutput![0]).not.toBe(items2[0]);
  });

  it('keeps synthetic ids unique when a later aborted turn reuses an earlier call_id', () => {
    const history = historyFromMessages([
      message({
        id: 'm1',
        content: 'one',
        meta: {
          responsesOutput: [
            { type: 'function_call', id: 'fc_1', call_id: 'call_0', name: 'bash', arguments: '{}' },
          ],
        },
        toolCalls: [callRecord({ id: 'call_0', messageId: 'm1', result: 'r1' })],
      }),
      message({
        id: 'm2',
        content: 'two',
        meta: {
          responsesOutput: [
            { type: 'function_call', id: 'fc_2', call_id: 'call_0', name: 'bash', arguments: '{}' },
          ],
        },
        toolCalls: [],
      }),
    ]);
    const assistants = history.filter((entry) => entry.role === 'assistant');
    expect(assistants[0]!.toolCalls?.map((call) => call.id)).toEqual(['call_0']);
    expect(assistants[1]!.toolCalls?.map((call) => call.id)).toEqual(['1_call_0_missing0']);
    expect(assistants[1]!.responsesOutput![0]!.call_id).toBe('1_call_0_missing0');
    const outputs = history.filter((entry) => entry.role === 'tool');
    expect(outputs.map((entry) => entry.toolCallId)).toEqual(['call_0', '1_call_0_missing0']);
    expect(outputs[1]).toMatchObject({ content: 'Interrupted: this tool did not finish.' });
  });

  it('does not synthesize outputs when stored calls cover every Responses function_call', () => {
    const items = [
      { type: 'function_call', id: 'fc_a', call_id: 'call_A', name: 'bash', arguments: '{}' },
      { type: 'function_call', id: 'fc_b', call_id: 'call_B', name: 'bash', arguments: '{}' },
    ];
    const history = historyFromMessages([
      message({
        content: 'working',
        meta: { responsesOutput: items },
        toolCalls: [
          callRecord({ id: 'call_A', result: 'r1' }),
          callRecord({ id: 'call_B', result: 'r2' }),
        ],
      }),
    ]);
    const outputs = history.filter((entry) => entry.role === 'tool');
    expect(outputs.map((entry) => entry.content)).toEqual(['r1', 'r2']);
    expect(history[0]!.toolCalls?.map((call) => call.id)).toEqual(['call_A', 'call_B']);
    expect(outputs.map((entry) => entry.toolCallId)).toEqual(['call_A', 'call_B']);
  });
});

describe('providerSafeToolIds', () => {
  it('dedupes repeated instance ids and falls back for empty ids', () => {
    const mapped = providerSafeToolIds(['a', 'a', '', 'a#1', 'a_1']);
    expect(mapped.get('a')).toBe('a');
    expect(mapped.get('')).toBe('call');
    expect(mapped.get('a#1')).toBe('a_1');
    expect(mapped.get('a_1')).toBe('a_1_2');
    expect(mapped.size).toBe(4);
  });
});
