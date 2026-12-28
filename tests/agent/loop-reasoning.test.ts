import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { historyFromMessages, runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import { AnthropicClient } from '@/lib/agent/llm';
import { requireProviderPreset } from '@/lib/providers/registry';
import type { AgentEvent, LLMClient, LLMRequest } from '@/lib/agent/types';

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-loop-reasoning-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'deepseek-flash' }).id;
  events = [];
});

afterEach(() => {
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function deps(overrides: Partial<RunDeps>): RunDeps {
  return {
    sessionId,
    prompt: 'do the thing',
    store,
    providerId: 'deepseek',
    model: 'deepseek-flash',
    permissionMode: 'auto',
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    requestApproval: async () => ({ decision: 'allow' }) as const,
    askUser: async () => 'an answer',
    summarizer: async () => 'summary',
    maxHistoryChars: 10_000_000,
    llm: {
      async *stream() {
        yield { type: 'text', delta: 'unused' } as const;
      },
    },
    ...overrides,
  };
}

describe('provider reasoning on abort', () => {
  it('persists partial reasoning when a stream aborts mid-thought', async () => {
    const controller = new AbortController();
    let streamed: () => void = () => undefined;
    const streamedReasoning = new Promise<void>((resolve) => (streamed = resolve));
    const abortingLLM: LLMClient = {
      async *stream(request) {
        yield { type: 'reasoning', delta: 'partial thought' };
        streamed();
        await new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('Aborted')), {
            once: true,
          });
        });
      },
    };
    const run = runAgentLoop(deps({ llm: abortingLLM, signal: controller.signal }));
    await streamedReasoning;
    controller.abort();
    expect((await run).status).toBe('aborted');
    const stored = store.getSession(sessionId)!;
    expect(stored.messages.find((m) => m.meta.reasoningContent)?.meta.reasoningContent).toBe(
      'partial thought',
    );
    expect(JSON.stringify(events)).not.toContain('partial thought');
  });
});

describe('Anthropic thinking block preservation', () => {
  it('drops the whole signed set when a block carries a configured secret', async () => {
    const requests: LLMRequest[] = [];
    let turn = 0;
    const llm: LLMClient = {
      async *stream(request) {
        requests.push(request);
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'thinking_block',
            block: {
              type: 'thinking',
              thinking: 'plan with loopthinkingsecret99 inside',
              signature: 'sig-abc',
              afterBlocks: 0,
              prefixHash: 'prefixhashvalue123',
            },
          };
          yield { type: 'text', delta: 'working' };
          yield {
            type: 'tool_call',
            call: { id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
          };
        } else {
          yield { type: 'text', delta: 'done' };
        }
        yield {
          type: 'usage',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
        yield { type: 'finish', reason: turn === 1 ? 'tool_calls' : 'stop' };
      },
    };
    const result = await runAgentLoop(
      deps({
        llm,
        providerId: 'anthropic',
        model: 'claude-sonnet-5-6',
        secrets: ['loopthinkingsecret99'],
      }),
    );
    expect(result.status).toBe('completed');
    // Editing a signed block would break its signature, so a tainted set
    // drops whole from the in-run history, stored meta, and rebuilds.
    const assistant = requests[1]!.messages.find((message) => message.role === 'assistant');
    expect(assistant?.thinkingBlocks).toBeUndefined();
    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.role === 'assistant');
    expect(persisted?.meta.thinkingBlocks).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('loopthinkingsecret99');
    const rebuilt = historyFromMessages(stored.messages, ['loopthinkingsecret99']);
    expect(rebuilt.find((message) => message.role === 'assistant')?.thinkingBlocks).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain('plan with loopthinkingsecret99');
    expect(JSON.stringify(events)).not.toContain('thinkingBlocks');
    expect(JSON.stringify(events)).not.toContain('prefixhashvalue123');
    // The second-turn request never carried the secret in any field.
    expect(JSON.stringify(requests[1])).not.toContain('loopthinkingsecret99');
  });

  it('preserves signed blocks verbatim when no block carries a configured secret', async () => {
    const requests: LLMRequest[] = [];
    let turn = 0;
    const block = {
      type: 'thinking' as const,
      thinking: 'plan cleanly offline',
      signature: 'sig-clean',
      afterBlocks: 0,
      prefixHash: 'prefixhashvalue456',
    };
    const llm: LLMClient = {
      async *stream(request) {
        requests.push(request);
        turn += 1;
        if (turn === 1) {
          yield { type: 'thinking_block', block };
          yield { type: 'text', delta: 'working' };
          yield {
            type: 'tool_call',
            call: { id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
          };
        } else {
          yield { type: 'text', delta: 'done' };
        }
        yield {
          type: 'usage',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
        yield { type: 'finish', reason: turn === 1 ? 'tool_calls' : 'stop' };
      },
    };
    const result = await runAgentLoop(
      deps({
        llm,
        providerId: 'anthropic',
        model: 'claude-sonnet-5-6',
        secrets: ['someotherconfiguredsecret99'],
      }),
    );
    expect(result.status).toBe('completed');
    const assistant = requests[1]!.messages.find(
      (message) => message.role === 'assistant' && message.thinkingBlocks,
    );
    expect(assistant?.thinkingBlocks).toEqual([block]);
    const stored = store.getSession(sessionId)!;
    expect(
      stored.messages.find((message) => message.meta.thinkingBlocks)?.meta.thinkingBlocks,
    ).toEqual([block]);
    expect(JSON.stringify(events)).not.toContain('plan cleanly offline');
  });

  it('drops every block when one block in the set carries a secret', async () => {
    let turn = 0;
    const llm: LLMClient = {
      async *stream() {
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'thinking_block',
            block: {
              type: 'thinking' as const,
              thinking: 'innocent plan',
              signature: 'sig-1',
              afterBlocks: 0,
            },
          };
          yield {
            type: 'thinking_block',
            block: {
              type: 'redacted_thinking' as const,
              data: 'opaque-multisecret99-blob',
              afterBlocks: 1,
            },
          };
          yield { type: 'text', delta: 'working' };
        } else {
          yield { type: 'text', delta: 'done' };
        }
        yield {
          type: 'usage',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const result = await runAgentLoop(
      deps({
        llm,
        providerId: 'anthropic',
        model: 'claude-sonnet-5-6',
        secrets: ['multisecret99'],
      }),
    );
    expect(result.status).toBe('completed');
    const stored = store.getSession(sessionId)!;
    expect(
      stored.messages.find((message) => message.role === 'assistant')?.meta.thinkingBlocks,
    ).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('multisecret99');
    expect(JSON.stringify(stored)).not.toContain('innocent plan');
  });

  it('drops secret-bearing thinking blocks on abort persistence', async () => {
    const controller = new AbortController();
    let streamed: () => void = () => undefined;
    const streamedBlock = new Promise<void>((resolve) => (streamed = resolve));
    const llm: LLMClient = {
      async *stream(request) {
        yield {
          type: 'thinking_block',
          block: {
            type: 'thinking' as const,
            thinking: 'abort plan abortsecret99 inside',
            signature: 'sig-abort',
            afterBlocks: 0,
          },
        };
        yield { type: 'text', delta: 'partial' };
        streamed();
        await new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('Aborted')), {
            once: true,
          });
        });
      },
    };
    const run = runAgentLoop(
      deps({
        llm,
        providerId: 'anthropic',
        model: 'claude-sonnet-5-6',
        secrets: ['abortsecret99'],
        signal: controller.signal,
      }),
    );
    await streamedBlock;
    controller.abort();
    expect((await run).status).toBe('aborted');
    const stored = store.getSession(sessionId)!;
    expect(JSON.stringify(stored)).not.toContain('abortsecret99');
    expect(JSON.stringify(stored)).not.toContain('sig-abort');
  });

  it('drops secret-bearing thinking blocks on stream-error persistence', async () => {
    const llm: LLMClient = {
      async *stream() {
        yield {
          type: 'thinking_block',
          block: {
            type: 'thinking' as const,
            thinking: 'error plan errorsecret99 inside',
            signature: 'sig-error',
            afterBlocks: 0,
          },
        };
        yield { type: 'text', delta: 'partial' };
        throw new Error('stream broke hard');
      },
    };
    const result = await runAgentLoop(
      deps({
        llm,
        providerId: 'anthropic',
        model: 'claude-sonnet-5-6',
        secrets: ['errorsecret99'],
      }),
    );
    expect(result.status).toBe('error');
    const stored = store.getSession(sessionId)!;
    expect(JSON.stringify(stored)).not.toContain('errorsecret99');
    expect(JSON.stringify(stored)).not.toContain('sig-error');
    expect(JSON.stringify(events)).not.toContain('error plan');
  });

  it('replays a withheld thinking set as plain text with no thinking blocks', async () => {
    const requests: LLMRequest[] = [];
    let turn = 0;
    const llm: LLMClient = {
      async *stream(request) {
        requests.push(request);
        turn += 1;
        if (turn === 1) {
          // Simulates the Anthropic client withholding a set streamed
          // across multiple text blocks: only the merged text arrives.
          yield { type: 'text', delta: 'A' };
          yield { type: 'text', delta: 'B' };
          yield {
            type: 'tool_call',
            call: { id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
          };
        } else {
          yield { type: 'text', delta: 'done' };
        }
        yield {
          type: 'usage',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
        yield { type: 'finish', reason: turn === 1 ? 'tool_calls' : 'stop' };
      },
    };
    const result = await runAgentLoop(
      deps({ llm, providerId: 'anthropic', model: 'claude-sonnet-5-6' }),
    );
    expect(result.status).toBe('completed');
    const assistant = requests[1]!.messages.find((message) => message.role === 'assistant');
    expect(assistant?.content).toBe('AB');
    expect(assistant?.thinkingBlocks).toBeUndefined();
  });

  it('persists a completed buffered block when the Anthropic stream aborts', async () => {
    const controller = new AbortController();
    const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;
    const frames = [
      frame({ type: 'message_start', message: { usage: { input_tokens: 3 } } }),
      frame({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: 'plan hard', signature: 'sig-abc' },
      }),
      frame({ type: 'content_block_stop', index: 0 }),
      frame({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'partial' },
      }),
      frame({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: ' more' },
      }),
      // Trailing frame: aborting on its pull may preempt its processing,
      // but the earlier text frames have already reached the loop.
      frame({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: '!' },
      }),
    ];
    const encoder = new TextEncoder();
    let pulls = 0;
    const gated = new Response(
      new ReadableStream<Uint8Array>({
        pull(streamController) {
          pulls += 1;
          const next = frames[pulls - 1];
          if (next !== undefined) streamController.enqueue(encoder.encode(next));
          // Abort on the last frame's pull: its read has already resolved,
          // so the client sees the payload and throws Aborted with the
          // completed block still buffered for the catch-path flush.
          if (pulls === frames.length) controller.abort();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
    const llm = new AnthropicClient(
      requireProviderPreset('anthropic'),
      { kind: 'api-key', apiKey: 'sk-ant-test-key' },
      (async () => gated) as unknown as typeof fetch,
    );
    const result = await runAgentLoop(
      deps({
        llm,
        providerId: 'anthropic',
        model: 'claude-sonnet-5-6',
        signal: controller.signal,
      }),
    );
    expect(result.status).toBe('aborted');
    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.meta.thinkingBlocks);
    expect(persisted?.meta.thinkingBlocks).toHaveLength(1);
    expect(persisted?.meta.thinkingBlocks?.[0]).toMatchObject({
      type: 'thinking',
      thinking: 'plan hard',
      signature: 'sig-abc',
      prefixHash: expect.any(String),
    });
    expect(persisted?.content).toContain('partial');
    expect(JSON.stringify(events)).not.toContain('sig-abc');
  });
});

describe('Responses replay redaction at persistence', () => {
  const secret = 'responsesredactsecret99';
  const reasoningItem = {
    type: 'reasoning',
    id: 'rs_1',
    encrypted_content: `enc-${secret}`,
    summary: [],
  };
  const functionItem = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'bash',
    arguments: `{"command":"ls ${secret}"}`,
  };

  it('redacts readable Responses strings in stored meta but keeps the in-run history verbatim', async () => {
    const requests: LLMRequest[] = [];
    let turn = 0;
    const llm: LLMClient = {
      async *stream(request) {
        requests.push(request);
        turn += 1;
        if (turn === 1) {
          yield { type: 'responses_output', item: reasoningItem };
          yield { type: 'responses_output', item: functionItem };
          yield { type: 'text', delta: `visible ${secret}` };
          yield {
            type: 'tool_call',
            call: { id: 'call_1', name: 'bash', arguments: `{"command":"ls ${secret}"}` },
          };
        } else {
          yield { type: 'text', delta: 'done' };
        }
        yield {
          type: 'usage',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
        yield { type: 'finish', reason: turn === 1 ? 'tool_calls' : 'stop' };
      },
    };
    const result = await runAgentLoop(
      deps({ llm, providerId: 'openai', model: 'gpt-6.2-sol', secrets: [secret] }),
    );
    expect(result.status).toBe('completed');
    // Same-run replay keeps the original items.
    const inRun = requests[1]!.messages.find((message) => message.responsesOutput);
    expect(JSON.stringify(inRun?.responsesOutput)).toContain(secret);

    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.meta.responsesOutput);
    expect(persisted?.content).not.toContain(secret);
    expect(persisted?.content).toContain('[redacted]');
    const [reasoning, call] = persisted!.meta.responsesOutput!;
    expect(reasoning).toMatchObject({
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: `enc-${secret}`,
    });
    expect(call).toMatchObject({
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'bash',
    });
    expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(call)).toContain('[redacted]');
  });

  it('redacts Responses items on the abort persistence path', async () => {
    const controller = new AbortController();
    let streamed: () => void = () => undefined;
    const streamedItem = new Promise<void>((resolve) => (streamed = resolve));
    const llm: LLMClient = {
      async *stream(request) {
        yield { type: 'responses_output', item: reasoningItem };
        yield { type: 'responses_output', item: functionItem };
        streamed();
        await new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('Aborted')), {
            once: true,
          });
        });
      },
    };
    const run = runAgentLoop(
      deps({
        llm,
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        secrets: [secret],
        signal: controller.signal,
      }),
    );
    await streamedItem;
    controller.abort();
    expect((await run).status).toBe('aborted');
    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.meta.responsesOutput);
    const [reasoning, call] = persisted!.meta.responsesOutput!;
    expect(reasoning).toMatchObject({ id: 'rs_1', encrypted_content: `enc-${secret}` });
    expect(call).toMatchObject({ call_id: 'call_1', name: 'bash' });
    expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(call)).toContain('[redacted]');
  });
});

describe('stream failure partial preservation and secret refresh', () => {
  const secret = 'replayrefreshsecret99';

  it('forces secret refresh for replay-only output on the main path', async () => {
    const forces: boolean[] = [];
    const llm: LLMClient = {
      async *stream() {
        yield {
          type: 'responses_output',
          item: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: `hi ${secret}` }],
          },
        };
        yield {
          type: 'usage',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const result = await runAgentLoop(
      deps({
        llm,
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        secrets: (force?: boolean) => {
          forces.push(force === true);
          return force ? [secret] : [];
        },
      }),
    );
    expect(result.status).toBe('completed');
    expect(forces).toContain(true);
    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.meta.responsesOutput);
    expect(JSON.stringify(persisted?.meta.responsesOutput)).not.toContain(secret);
    expect(JSON.stringify(persisted?.meta.responsesOutput)).toContain('[redacted]');
  });

  it('forces secret refresh for replay-only output on the abort path', async () => {
    const forces: boolean[] = [];
    const controller = new AbortController();
    let streamed: () => void = () => undefined;
    const streamedItem = new Promise<void>((resolve) => (streamed = resolve));
    const llm: LLMClient = {
      async *stream(request) {
        yield {
          type: 'responses_output',
          item: {
            type: 'reasoning',
            id: 'rs_1',
            encrypted_content: `enc-${secret}`,
          },
        };
        yield {
          type: 'responses_output',
          item: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: `silent ${secret}` }],
          },
        };
        streamed();
        await new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('Aborted')), {
            once: true,
          });
        });
      },
    };
    const run = runAgentLoop(
      deps({
        llm,
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        signal: controller.signal,
        secrets: (force?: boolean) => {
          forces.push(force === true);
          return force ? [secret] : [];
        },
      }),
    );
    await streamedItem;
    controller.abort();
    expect((await run).status).toBe('aborted');
    expect(forces).toContain(true);
    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.meta.responsesOutput);
    const [reasoning, message] = persisted!.meta.responsesOutput!;
    expect(reasoning).toMatchObject({ id: 'rs_1', encrypted_content: `enc-${secret}` });
    expect(JSON.stringify(message)).not.toContain(secret);
    expect(JSON.stringify(message)).toContain('[redacted]');
  });

  it('preserves redacted partials on a non-abort stream error without executing tools', async () => {
    const llm: LLMClient = {
      async *stream() {
        yield {
          type: 'responses_output',
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'bash',
            arguments: `{"command":"ls ${secret}"}`,
          },
        };
        yield { type: 'text', delta: `partial ${secret}` };
        yield {
          type: 'tool_call',
          call: { id: 'call_1', name: 'bash', arguments: `{"command":"ls ${secret}"}` },
        };
        throw new Error('stream broke hard');
      },
    };
    const result = await runAgentLoop(
      deps({ llm, providerId: 'openai', model: 'gpt-6.2-sol', secrets: [secret] }),
    );
    expect(result.status).toBe('error');
    expect(result.error).toContain('stream broke hard');
    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.meta.responsesOutput);
    expect(persisted?.content).toBe('partial [redacted]');
    expect(persisted?.meta.error).toContain('stream broke hard');
    expect(JSON.stringify(persisted?.meta.responsesOutput)).not.toContain(secret);
    // The buffered tool call never executed: no tool-call row exists.
    expect(persisted?.toolCalls).toHaveLength(0);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(
      events.some((event) => event.type === 'text_delta' && event.delta === 'partial [redacted]'),
    ).toBe(true);
  });

  it('emits redacted partial text on a non-abort error without persistence', async () => {
    const llm: LLMClient = {
      async *stream() {
        yield { type: 'text', delta: `partial ${secret}` };
        throw new Error('stream broke hard');
      },
    };
    const result = await runAgentLoop(
      deps({
        llm,
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        secrets: [secret],
        store: undefined,
        persist: false,
      }),
    );
    expect(result.status).toBe('error');
    expect(
      events.some((event) => event.type === 'text_delta' && event.delta === 'partial [redacted]'),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});
