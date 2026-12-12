import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { runAgentLoop } from '@/lib/agent/loop';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';
import type { ToolName } from '@/lib/types';

interface ScriptedResponse {
  text?: string;
  calls?: ProviderToolCall[];
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

class ScriptedLLM implements LLMClient {
  private index = 0;

  constructor(private responses: ScriptedResponse[]) {}

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    const response = this.responses[this.index] ?? { text: 'done' };
    this.index += 1;
    if (request.signal.aborted) throw new Error('Aborted');
    for (const call of response.calls ?? []) yield { type: 'tool_call', call };
    if (response.text) yield { type: 'text', delta: response.text };
    if (response.usage) yield { type: 'usage', usage: response.usage };
    yield { type: 'finish', reason: response.calls?.length ? 'tool_calls' : 'stop' };
  }
}

function call(id: string, name: ToolName, args: Record<string, unknown>): ProviderToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sweep-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
});

afterEach(() => {
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function deps(overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    prompt: 'sweep prompt',
    llm: new ScriptedLLM([]) as LLMClient,
    store,
    model: 'test-model',
    permissionMode: 'auto' as const,
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal: new AbortController().signal,
    emit: (event: AgentEvent) => events.push(event),
    requestApproval: async () => ({ decision: 'allow' }) as const,
    askUser: async () => 'an answer',
    summarizer: async () => 'summary',
    maxHistoryChars: 10_000_000,
    ...overrides,
  };
}

describe('loop branch sweep', () => {
  it('reconstructs history with interrupted tools and empty assistant turns', async () => {
    store.appendMessage(sessionId, 'user', 'first question');
    store.appendMessage(sessionId, 'assistant', ''); // empty assistant turns are skipped
    store.addToolCall({
      sessionId,
      messageId: null,
      tool: 'bash',
      args: {},
      status: 'interrupted',
    });
    const result = await runAgentLoop({
      ...deps({ prompt: 'continue' }),
      llm: new ScriptedLLM([{ text: 'resumed' }]),
    });
    expect(result.status).toBe('completed');
    const detail = store.getSession(sessionId)!;
    expect(detail.messages.at(-1)!.content).toBe('resumed');
  });

  it('denies writes in plan mode without approval prompts', async () => {
    const result = await runAgentLoop({
      ...deps({ permissionMode: 'plan' }),
      llm: new ScriptedLLM([
        { calls: [call('w1', 'write_file', { path: 'plan.txt', content: 'no' })] },
        { text: 'accepted the refusal' },
      ]),
    });
    expect(result.status).toBe('completed');
    const tool = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.status).toBe('denied');
    expect(tool.result).toContain('Plan mode is read-only');
    expect(fs.existsSync(path.join(workspace, 'plan.txt'))).toBe(false);
    expect(events.some((event) => event.type === 'approval_required')).toBe(false);
  });

  it('honours the per-run allowed tool list without prompting', async () => {
    const result = await runAgentLoop({
      ...deps({ permissionMode: 'default', allowedTools: new Set(['write_file']) }),
      llm: new ScriptedLLM([
        { calls: [call('w1', 'write_file', { path: 'allowed.txt', content: 'yes' })] },
        { text: 'wrote it' },
      ]),
    });
    expect(result.status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'allowed.txt'))).toBe(true);
    expect(events.some((event) => event.type === 'approval_required')).toBe(false);
  });

  it('generates call ids when the provider omits them', async () => {
    const result = await runAgentLoop({
      ...deps(),
      llm: new ScriptedLLM([
        { calls: [{ id: '', name: 'list_dir', arguments: '{}' }] },
        { text: 'listed' },
      ]),
    });
    expect(result.status).toBe('completed');
    const tool = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.id).not.toBe('');
  });

  it('survives malformed tool arguments JSON', async () => {
    const result = await runAgentLoop({
      ...deps(),
      llm: new ScriptedLLM([
        { calls: [{ id: 'bad', name: 'write_file', arguments: 'not-json {' }] },
        { text: 'handled' },
      ]),
    });
    expect(result.status).toBe('completed');
    const tool = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.status).toBe('error');
    expect(tool.result).toContain('Tool error');
  });

  it('skips the remaining tools after an abort mid-turn', async () => {
    const controller = new AbortController();
    const resultPromise = runAgentLoop({
      ...deps({ signal: controller.signal }),
      llm: new ScriptedLLM([
        {
          calls: [
            { id: 'slow', name: 'bash', arguments: JSON.stringify({ command: 'sleep 5' }) },
            { id: 'never', name: 'list_dir', arguments: '{}' },
          ],
        },
      ]),
    });
    // Aborting while the first tool is still running stops the whole turn.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(controller.signal.aborted).toBe(false);
    controller.abort();
    const result = await resultPromise;
    expect(controller.signal.aborted).toBe(true);
    expect(result.status).toBe('aborted');
    const calls = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls);
    expect(calls.map((item) => item.id)).toEqual(['slow']);
  }, 15_000);

  it('updates todos in store-less runs without persisting anything', async () => {
    const result = await runAgentLoop({
      ...deps({ store: undefined, persist: false }),
      llm: new ScriptedLLM([
        {
          calls: [
            {
              id: 't',
              name: 'todo_write',
              arguments: JSON.stringify({ todos: [{ content: 'only', status: 'pending' }] }),
            },
          ],
        },
        { text: 'planned' },
      ]),
    });
    expect(result.status).toBe('completed');
    expect(events.some((event) => event.type === 'todo_update')).toBe(true);
    expect(events.some((event) => event.type === 'run_started')).toBe(true);
  });

  it('treats dismissed questions as empty answers', async () => {
    const result = await runAgentLoop({
      ...deps({ askUser: async () => '   ' }),
      llm: new ScriptedLLM([
        { calls: [call('q1', 'ask_user', { question: 'Proceed?' })] },
        { text: 'Continuing anyway.' },
      ]),
    });
    expect(result.status).toBe('completed');
    const tool = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.result).toContain('dismissed');
    const answered = events.find((event) => event.type === 'question_answered');
    expect(answered).toMatchObject({
      answer: 'The user dismissed the question without answering.',
    });
  });

  it('does not emit a usage event when the provider omits usage', async () => {
    await runAgentLoop({
      ...deps(),
      llm: new ScriptedLLM([{ text: 'no usage here' }]),
    });
    expect(events.some((event) => event.type === 'usage')).toBe(false);
  });
});

describe('loop remaining branches', () => {
  it('normalises null and array tool arguments', async () => {
    const result = await runAgentLoop({
      ...deps(),
      llm: new ScriptedLLM([
        { calls: [{ id: 'n1', name: 'list_dir', arguments: 'null' }] },
        { calls: [{ id: 'n2', name: 'list_dir', arguments: '[1,2]' }] },
        { text: 'done' },
      ]),
    });
    expect(result.status).toBe('completed');
    const calls = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls);
    expect(calls).toHaveLength(2);
    expect(calls.every((item) => item.status === 'success')).toBe(true);
  });

  it('skips system messages and records missing tool results in history', async () => {
    store.appendMessage(sessionId, 'system', 'system note');
    store.appendMessage(sessionId, 'user', 'hello');
    store.appendMessage(sessionId, 'assistant', '');
    store.addToolCall({
      sessionId,
      messageId: null,
      tool: 'bash',
      args: {},
      status: 'error',
    });
    const result = await runAgentLoop({
      ...deps({ prompt: 'next' }),
      llm: new ScriptedLLM([{ text: 'ok' }]),
    });
    expect(result.status).toBe('completed');
  });

  it('stringifies non-error LLM failures', async () => {
    class StringThrow implements LLMClient {
      async *stream(): AsyncGenerator<LLMChunk> {
        throw 'plain string failure';
      }
    }
    const result = await runAgentLoop(deps({ llm: new StringThrow() }));
    expect(result.status).toBe('error');
    const errorEvent = events.find((event) => event.type === 'error');
    expect(errorEvent).toMatchObject({ message: 'plain string failure' });
  });

  it('aborts while waiting on a question and skips later tools', async () => {
    const controller = new AbortController();
    const askUser = (_question: string, _options?: string[], _callId?: string): Promise<string> =>
      new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve('an answer'), 5000);
        controller.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve('');
          },
          { once: true },
        );
      });
    const resultPromise = runAgentLoop({
      ...deps({ signal: controller.signal, askUser }),
      llm: new ScriptedLLM([
        {
          calls: [
            { id: 'q', name: 'ask_user', arguments: JSON.stringify({ question: 'Go?' }) },
            { id: 'after', name: 'list_dir', arguments: '{}' },
          ],
        },
      ]),
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    controller.abort();
    const result = await resultPromise;
    expect(result.status).toBe('aborted');
    const calls = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .map((item) => item.id);
    expect(calls).toEqual(['q']);
  }, 10_000);

  it('passes explicit maxTurns to subagents', async () => {
    const maxTurnsSeen: Array<number | undefined> = [];
    const result = await runAgentLoop({
      ...deps(),
      llm: new ScriptedLLM([
        {
          calls: [
            {
              id: 's',
              name: 'subagent',
              arguments: JSON.stringify({ description: 'd', prompt: 'p', maxTurns: 3 }),
            },
          ],
        },
        { text: 'delegated' },
      ]),
      runSubagent: async (input) => {
        maxTurnsSeen.push(input.maxTurns);
        return 'sub ok';
      },
    });
    expect(result.status).toBe('completed');
    expect(maxTurnsSeen).toEqual([3]);
  });
});
