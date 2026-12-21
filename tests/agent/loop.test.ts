import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import { createSubagentRunner } from '@/lib/agent/subagent';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';
import type { TokenUsage, ToolName } from '@/lib/types';

interface ScriptedResponse {
  text?: string;
  calls?: ProviderToolCall[];
  usage?: TokenUsage;
}

class ScriptedLLM implements LLMClient {
  private index = 0;
  readonly requests: LLMRequest[] = [];

  constructor(private responses: ScriptedResponse[]) {}

  get callsMade(): number {
    return this.index;
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    // Snapshot the messages: the loop keeps mutating its history array.
    this.requests.push({ ...request, messages: [...request.messages] });
    const response = this.responses[this.index] ?? { text: 'done' };
    this.index += 1;
    if (response.text) yield { type: 'text', delta: response.text };
    for (const call of response.calls ?? []) yield { type: 'tool_call', call };
    yield {
      type: 'usage',
      usage: response.usage ?? { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    };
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
let llm: ScriptedLLM;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-loop-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
  llm = new ScriptedLLM([]);
});

afterEach(() => {
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});
function deps(overrides: Partial<RunDeps> = {}): RunDeps {
  return {
    sessionId,
    prompt: 'do the thing',
    llm,
    store,
    model: 'test-model',
    permissionMode: 'auto',
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    requestApproval: async () => ({ decision: 'allow' }) as const,
    askUser: async () => 'an answer',
    summarizer: async () => 'summary',
    maxHistoryChars: 10_000_000,
    ...overrides,
  };
}

function streamedDeltaText(events: AgentEvent[]): string {
  return events
    .filter((event) => event.type === 'text_delta')
    .map((event) => (event as { delta: string }).delta)
    .join('');
}

describe('runAgentLoop', () => {
  it('redacts arguments in assistant_end events but executes the originals', async () => {
    const secret = 'hunter2secretvalue99';
    llm = new ScriptedLLM([
      { calls: [call('c-secret', 'write_file', { path: 'x.txt', content: `token ${secret}` })] },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ llm, secrets: [secret] }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as
      { toolCalls?: Array<{ arguments: string }> } | undefined;
    expect(assistantEnd).toBeDefined();
    expect(JSON.stringify(assistantEnd!.toolCalls)).not.toContain(secret);
    expect(JSON.stringify(assistantEnd!.toolCalls)).toContain('[redacted]');
    expect(fs.readFileSync(path.join(workspace, 'x.txt'), 'utf8')).toBe(`token ${secret}`);
    const persisted = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((entry) => entry.id === 'c-secret')!;
    expect(JSON.stringify(persisted.args)).not.toContain(secret);
  });

  it('redacts credential-named argument fields in assistant_end events', async () => {
    const custom = 'customvalue123456';
    llm = new ScriptedLLM([
      {
        calls: [
          call('c-field', 'write_file', {
            path: 'x.txt',
            content: 'body',
            api_key: custom,
          }),
        ],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ llm }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as
      { toolCalls?: Array<{ arguments: string }> } | undefined;
    expect(JSON.stringify(assistantEnd!.toolCalls)).not.toContain(custom);
    expect(JSON.stringify(assistantEnd!.toolCalls)).toContain('[redacted]');
    const persisted = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((entry) => entry.id === 'c-field')!;
    expect(JSON.stringify(persisted.args)).not.toContain(custom);
  });

  it('text-redacts malformed JSON arguments in assistant_end events', async () => {
    const secret = 'hunter2secretvalue99';
    llm = new ScriptedLLM([
      {
        calls: [
          {
            id: 'c-bad',
            name: 'write_file',
            arguments: `{broken apiKey: ${secret}}`,
          } as ProviderToolCall,
        ],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ llm, secrets: [secret] }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as
      { toolCalls?: Array<{ arguments: string }> } | undefined;
    expect(assistantEnd!.toolCalls?.[0]?.arguments).not.toContain(secret);
  });

  it('does not crash on a malformed secrets getter', async () => {
    const custom = 'customvalue123456';
    llm = new ScriptedLLM([
      {
        calls: [
          call('c-malformed', 'write_file', {
            path: 'x.txt',
            content: 'body',
            api_key: custom,
          }),
        ],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ llm, secrets: (() => undefined) as never }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as
      { toolCalls?: Array<{ arguments: string }> } | undefined;
    expect(JSON.stringify(assistantEnd!.toolCalls)).not.toContain(custom);
  });

  it('redacts with a secret from a later getter call after an undefined first call', async () => {
    const secret = 'latersecretvalue99';
    let calls = 0;
    llm = new ScriptedLLM([
      { calls: [call('c-first', 'write_file', { path: 'a.txt', content: 'one' })] },
      { calls: [call('c-second', 'write_file', { path: 'b.txt', content: `token ${secret}` })] },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(
      deps({
        llm,
        secrets: (() => {
          calls += 1;
          return calls === 1 ? undefined : [secret];
        }) as never,
      }),
    );
    expect(result.status).toBe('completed');
    const ends = events.filter((event) => event.type === 'assistant_end') as Array<{
      toolCalls?: Array<{ arguments: string }>;
    }>;
    expect(ends).toHaveLength(3);
    expect(JSON.stringify(ends[1]!.toolCalls)).not.toContain(secret);
    expect(JSON.stringify(ends[1]!.toolCalls)).toContain('[redacted]');
  });

  it('forces a secrets refresh for assistant_end instead of serving the TTL cache', async () => {
    const secret = 'turnsecretvalue123';
    llm = new ScriptedLLM([
      {
        calls: [call('c-ttl-turn', 'write_file', { path: 'a.txt', content: `token ${secret}` })],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(
      deps({
        llm,
        // Zero-argument reads serve a stale cache; only forced reads see it.
        secrets: (force = false) => (force ? [secret] : []),
      }),
    );
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as
      { toolCalls?: Array<{ arguments: string }> } | undefined;
    expect(assistantEnd!.toolCalls?.[0]?.arguments).not.toContain(secret);
    expect(assistantEnd!.toolCalls?.[0]?.arguments).toContain('[redacted]');
  });
  it('redacts secret-bearing text in assistant_end events', async () => {
    const secret = 'assistanttextsecret99';
    llm = new ScriptedLLM([
      {
        text: `the token is ${secret}`,
        calls: [call('c-textsecret', 'write_file', { path: 'x.txt', content: 'body' })],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ llm, secrets: [secret] }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as
      { content?: string } | undefined;
    expect(assistantEnd!.content).not.toContain(secret);
    expect(assistantEnd!.content).toContain('[redacted]');
    expect(streamedDeltaText(events)).not.toContain(secret);
    expect(streamedDeltaText(events)).toContain('[redacted]');
    const stored = store.getSession(sessionId)!.messages;
    expect(JSON.stringify(stored)).not.toContain(secret);
  });
  it('keeps a secret split across text chunks out of every outward surface', async () => {
    const secret = 'splitsecretvalue99';
    class SplitLLM implements LLMClient {
      async *stream(): AsyncGenerator<LLMChunk> {
        yield { type: 'text', delta: 'token is splitsecret' };
        yield { type: 'text', delta: 'value99 end' };
        yield { type: 'finish', reason: 'stop' };
      }
    }
    const result = await runAgentLoop(deps({ llm: new SplitLLM(), secrets: [secret] }));
    expect(result.status).toBe('completed');
    expect(result.finalText).not.toContain(secret);
    expect(streamedDeltaText(events)).not.toContain(secret);
    const stored = store.getSession(sessionId)!.messages;
    expect(JSON.stringify(stored)).not.toContain(secret);
  });
  it('redacts buffered text on the abort path before persisting it', async () => {
    const secret = 'abortsecretvalue99';
    const controller = new AbortController();
    class AbortingTextLLM implements LLMClient {
      async *stream(): AsyncGenerator<LLMChunk> {
        yield { type: 'text', delta: `partial ${secret}` };
        controller.abort();
        throw new Error('Aborted');
      }
    }
    const result = await runAgentLoop(
      deps({ llm: new AbortingTextLLM(), secrets: [secret], signal: controller.signal }),
    );
    expect(result.status).toBe('aborted');
    expect(streamedDeltaText(events)).not.toContain(secret);
    expect(streamedDeltaText(events)).toContain('[redacted]');
    const stored = store.getSession(sessionId)!.messages;
    expect(JSON.stringify(stored)).not.toContain(secret);
  });
  it('forces a secrets refresh at rebuild and once more for text turns', async () => {
    let forced = 0;
    const countingGetter = (force = false): ReadonlyArray<string> => {
      if (force) forced += 1;
      return [];
    };
    llm = new ScriptedLLM([{ text: '' }]);
    const emptyResult = await runAgentLoop(deps({ llm, secrets: countingGetter }));
    expect(emptyResult.status).toBe('completed');
    expect(forced).toBe(1);
    llm = new ScriptedLLM([{ text: 'hello' }]);
    const textResult = await runAgentLoop(deps({ llm, secrets: countingGetter }));
    expect(textResult.status).toBe('completed');
    expect(forced).toBe(3);
  });
  it('retains previously observed secrets when a later lookup throws', async () => {
    const secret = 'retainedsecretvalue9';
    let broken = false;
    class TwoTurnLLM implements LLMClient {
      private turn = 0;
      async *stream(): AsyncGenerator<LLMChunk> {
        this.turn += 1;
        if (this.turn === 1) {
          const c = call('c-retain', 'write_file', { path: 'a.txt', content: `token ${secret}` });
          yield { type: 'tool_call', call: c };
        } else {
          broken = true;
          yield { type: 'text', delta: `again ${secret}` };
        }
        yield { type: 'finish', reason: this.turn === 1 ? 'tool_calls' : 'stop' };
      }
    }
    const result = await runAgentLoop(
      deps({
        llm: new TwoTurnLLM(),
        secrets: () => {
          if (broken) throw new Error('getter boom');
          return [secret, null] as unknown as string[];
        },
      }),
    );
    expect(result.status).toBe('completed');
    expect(result.finalText).not.toContain(secret);
    expect(result.finalText).toContain('[redacted]');
    expect(JSON.stringify(events)).not.toContain(secret);
  });
  it('text-redacts malformed JSON credential fields without configured secrets', async () => {
    const custom = 'customvalue123456';
    llm = new ScriptedLLM([
      {
        calls: [
          {
            id: 'c-badfield',
            name: 'write_file',
            arguments: `{broken apiKey: ${custom}}`,
          } as ProviderToolCall,
        ],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ llm }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as
      { toolCalls?: Array<{ arguments: string }> } | undefined;
    expect(assistantEnd!.toolCalls?.[0]?.arguments).not.toContain(custom);
    expect(assistantEnd!.toolCalls?.[0]?.arguments).toContain('[redacted]');
  });

  it('completes a text-only turn and persists both messages', async () => {
    llm = new ScriptedLLM([{ text: 'Hello from the model' }]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('Hello from the model');
    expect(result.turns).toBe(1);
    expect(result.usage.totalTokens).toBe(15);

    const session = store.getSession(sessionId)!;
    expect(session.messages).toHaveLength(2);
    expect(session.messages[0]).toMatchObject({ role: 'user', content: 'do the thing' });
    expect(session.messages[1]).toMatchObject({
      role: 'assistant',
      content: 'Hello from the model',
    });
    expect(session.stats.totalTokens).toBe(15);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'run_started',
        'assistant_start',
        'text_delta',
        'assistant_end',
        'run_completed',
      ]),
    );
  });

  it('completes without a store when persistence is disabled', async () => {
    llm = new ScriptedLLM([{ text: 'no store reply' }]);
    const result = await runAgentLoop(deps({ store: undefined, persist: false }));
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('no store reply');
  });

  it('executes tools and feeds results back to the model', async () => {
    llm = new ScriptedLLM([
      {
        text: 'Writing now',
        calls: [call('c1', 'write_file', { path: 'out.txt', content: 'hello' })],
      },
      { text: 'Finished' },
    ]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');
    expect(result.toolCalls).toBe(1);
    expect(fs.readFileSync(path.join(workspace, 'out.txt'), 'utf8')).toBe('hello');

    const session = store.getSession(sessionId)!;
    const assistant = session.messages.find((message) => message.role === 'assistant')!;
    expect(assistant.toolCalls).toHaveLength(1);
    expect(assistant.toolCalls[0]).toMatchObject({ tool: 'write_file', status: 'success' });
    expect(assistant.toolCalls[0]!.result).toContain('Created out.txt');
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['tool_call', 'tool_result']),
    );
  });

  it('denies tools when approval is rejected', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'denied.txt', content: 'nope' })] },
      { text: 'Understood, I will not write.' },
    ]);
    const result = await runAgentLoop(
      deps({
        permissionMode: 'default',
        requestApproval: async () => ({ decision: 'deny' }) as const,
      }),
    );
    expect(result.status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'denied.txt'))).toBe(false);
    const session = store.getSession(sessionId)!;
    const tool = session.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.status).toBe('denied');
    expect(tool.result).toMatch(/Permission denied/);
    expect(events.some((event) => event.type === 'approval_required')).toBe(true);
  });

  it('runs approved tools in default mode', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'approved.txt', content: 'yes' })] },
      { text: 'Done' },
    ]);
    await runAgentLoop(
      deps({
        permissionMode: 'default',
        requestApproval: async () => ({ decision: 'allow' }) as const,
      }),
    );
    expect(fs.existsSync(path.join(workspace, 'approved.txt'))).toBe(true);
  });

  it('stops at the turn limit', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'list_dir', {})] },
      { calls: [call('c2', 'list_dir', {})] },
      { calls: [call('c3', 'list_dir', {})] },
    ]);
    const result = await runAgentLoop(deps({ maxTurns: 2 }));
    expect(result.status).toBe('max_turns');
    expect(result.turns).toBe(2);
    expect(result.toolCalls).toBe(2);
    expect(llm.callsMade).toBe(2);
  });

  it('does not call the model when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    llm = new ScriptedLLM([{ text: 'never' }]);
    const result = await runAgentLoop(deps({ signal: controller.signal }));
    expect(result.status).toBe('aborted');
    expect(llm.callsMade).toBe(0);
  });

  it('surfaces unknown tool names as tool errors', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'does_not_exist' as ToolName, {})] },
      { text: 'Recovered' },
    ]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');
    const tool = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.status).toBe('error');
    expect(tool.result).toMatch(/unknown tool/);
  });

  it('handles ask_user questions end to end', async () => {
    llm = new ScriptedLLM([
      {
        calls: [call('q1', 'ask_user', { question: 'Which colour?', options: ['red', 'blue'] })],
      },
      { text: 'Using red.' },
    ]);
    const result = await runAgentLoop(deps({ askUser: async () => 'red' }));
    expect(result.status).toBe('completed');
    const tool = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.status).toBe('success');
    expect(tool.result).toContain('User answered: red');
    const question = events.find((event) => event.type === 'question');
    expect(question).toMatchObject({ question: 'Which colour?' });
    expect(events.some((event) => event.type === 'question_answered')).toBe(true);
  });

  it('updates the session todo list through todo_write', async () => {
    llm = new ScriptedLLM([
      {
        calls: [
          call('t1', 'todo_write', {
            todos: [
              { content: 'first', status: 'in_progress' },
              { content: 'second', status: 'pending' },
            ],
          }),
        ],
      },
      { text: 'Planned.' },
    ]);
    await runAgentLoop(deps());
    const session = store.getSession(sessionId)!;
    expect(session.todos).toHaveLength(2);
    expect(session.todos[0]).toMatchObject({ content: 'first', status: 'in_progress' });
    expect(events.some((event) => event.type === 'todo_update')).toBe(true);
  });

  it('runs subagents and returns their summary to the parent', async () => {
    llm = new ScriptedLLM([
      {
        calls: [
          call('s1', 'subagent', {
            description: 'research',
            prompt: 'inspect the workspace and report',
          }),
        ],
      },
      { text: 'nested answer' },
      { text: 'parent final' },
    ]);
    const runner = createSubagentRunner({
      sessionId,
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: path.join(workspace, '.data'),
      signal: new AbortController().signal,
      emit: (event) => events.push(event),
      requestApproval: async () => ({ decision: 'allow' }) as const,
      summarizer: async () => 'summary',
      maxHistoryChars: 10_000_000,
    });
    const result = await runAgentLoop(deps({ runSubagent: runner }));
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('parent final');
    const tool = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((item) => item.tool === 'subagent')!;
    expect(tool.status).toBe('success');
    expect(tool.result).toContain('nested answer');
  });
});

describe('runAgentLoop extras', () => {
  it('times out a tool via toolTimeoutMs and feeds the error back', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'bash', { command: 'sleep 5' })] },
      { text: 'handled' },
    ]);
    const result = await runAgentLoop(deps({ toolTimeoutMs: 60 }));
    expect(result.status).toBe('completed');
    const tool = store.getSession(sessionId)!.messages.flatMap((message) => message.toolCalls)[0]!;
    expect(tool.status).toBe('error');
    expect(tool.result).toContain('Tool timed out.');
    // The killed bash finalizes its log after the timeout error returns;
    // wait for that write so afterEach cleanup removes the workspace.
    await expect.poll(() => fs.existsSync(path.join(workspace, '.data', 'outputs'))).toBe(true);
  }, 15_000);

  it('emits a compaction event when history exceeds the budget', async () => {
    for (let index = 0; index < 14; index += 1) {
      store.appendMessage(sessionId, 'user', `older message ${index} ${'y'.repeat(400)}`);
      store.appendMessage(sessionId, 'assistant', 'ack');
    }
    llm = new ScriptedLLM([{ text: 'compact done' }]);
    const result = await runAgentLoop(
      deps({ prompt: 'newest'.repeat(100), maxHistoryChars: 8000 }),
    );
    expect(result.status).toBe('completed');
    const compaction = events.find((event) => event.type === 'compaction') as {
      droppedMessages: number;
      summary: string;
    };
    expect(compaction.droppedMessages).toBeGreaterThan(0);
    expect(compaction.summary).toBe('summary');
    const session = store.getSession(sessionId)!;
    expect(session.messages.at(-1)!.content).toBe('compact done');
  });

  it('rejects over-budget history before any summarizer or main model request', async () => {
    const marker = 'SECRET_PROMPT_MARKER ';
    for (let index = 0; index < 14; index += 1) {
      store.appendMessage(sessionId, 'user', marker.repeat(1000));
    }
    llm = new ScriptedLLM([{ text: 'should not be used' }]);
    const result = await runAgentLoop(
      deps({ prompt: 'continue', llm, summarizer: undefined, maxHistoryChars: 160_000 }),
    );
    expect(result.status).toBe('error');
    expect(llm.requests).toHaveLength(0);
    expect(events.some((event) => event.type === 'compaction')).toBe(false);
    const error = events.find((event) => event.type === 'error') as {
      message: string;
      fatal?: boolean;
    };
    expect(error.fatal).toBe(true);
    expect(error.message).toContain('160000-character budget');
    expect(error.message).toContain('preflight-over-budget');
    expect(error.message).toContain('Start a new session to continue');
    expect(error.message).not.toContain('Shorten the prompt');
    expect(error.message).not.toContain('SECRET_PROMPT_MARKER');
    expect(result.error).toBe(error.message);
    expect(events.at(-1)).toMatchObject({
      type: 'run_completed',
      status: 'error',
      error: error.message,
    });
    // The rejection persists on an empty assistant row so a reload shows it.
    const persisted = store.getSession(sessionId)!;
    const last = persisted.messages.at(-1)!;
    expect(last.role).toBe('assistant');
    expect(last.content).toBe('');
    expect(last.meta.error).toBe(error.message);
  });

  it('does not stamp a turn-2 over-budget error onto the completed turn-1 message', async () => {
    let drains = 0;
    llm = new ScriptedLLM([{ text: 'turn one done' }]);
    const result = await runAgentLoop(
      deps({
        prompt: 'first',
        llm,
        maxHistoryChars: 5500,
        drainQueuedMessages: () => {
          drains += 1;
          return drains === 2 ? ['x'.repeat(20_000)] : [];
        },
      }),
    );
    expect(result.status).toBe('error');
    // Only the turn-1 main request ran; turn 2 rejected at compaction.
    expect(llm.requests).toHaveLength(1);
    const error = events.find((event) => event.type === 'error') as { message: string };
    expect(error.message).toContain('5500-character budget');
    expect(error.message).toContain('trim-over-budget');
    const session = store.getSession(sessionId)!;
    const turnOne = session.messages.find((message) => message.content === 'turn one done')!;
    expect(turnOne).toBeDefined();
    expect(turnOne.meta.error).toBeUndefined();
    // The turn-2 failure instead lands on its own empty assistant row.
    const failed = session.messages.at(-1)!;
    expect(failed.role).toBe('assistant');
    expect(failed.content).toBe('');
    expect(failed.meta.error).toContain('5500-character budget');
  });

  it('settles aborted without a compaction card when aborted during summarization', async () => {
    for (let index = 0; index < 14; index += 1) {
      store.appendMessage(sessionId, 'user', `older message ${index} ${'y'.repeat(400)}`);
      store.appendMessage(sessionId, 'assistant', 'ack');
    }
    const controller = new AbortController();
    llm = new ScriptedLLM([{ text: 'should not run' }]);
    const result = await runAgentLoop(
      deps({
        prompt: 'newest'.repeat(100),
        llm,
        maxHistoryChars: 8000,
        signal: controller.signal,
        summarizer: async () => {
          controller.abort();
          throw new Error('aborted by user');
        },
      }),
    );
    expect(result.status).toBe('aborted');
    expect(result.error).toBeUndefined();
    expect(llm.requests).toHaveLength(0);
    expect(events.some((event) => event.type === 'compaction')).toBe(false);
    expect(events.some((event) => event.type === 'assistant_start')).toBe(false);
  });

  it('supports store-less ephemeral runs', async () => {
    llm = new ScriptedLLM([{ text: 'ephemeral answer' }]);
    const result = await runAgentLoop({
      ...deps(),
      store: undefined,
      persist: false,
    });
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('ephemeral answer');
  });

  it('marks aborted runs when the model stream aborts mid-turn', async () => {
    class AbortingLLM implements LLMClient {
      async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
        await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => resolve('late'), 5000);
          request.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('Aborted'));
            },
            { once: true },
          );
        });
        yield { type: 'text', delta: 'never' };
      }
    }
    const controller = new AbortController();
    const runPromise = runAgentLoop(deps({ signal: controller.signal, llm: new AbortingLLM() }));
    setTimeout(() => controller.abort(), 100);
    const result = await runPromise;
    expect(result.status).toBe('aborted');
  }, 10_000);
});

describe('runAgentLoop failure paths', () => {
  it('reports model stream failures and stores the error on the message', async () => {
    class ExplodingLLM implements LLMClient {
      async *stream(): AsyncGenerator<LLMChunk> {
        yield { type: 'text', delta: 'par' };
        throw new Error('provider socket reset');
      }
    }
    const result = await runAgentLoop(deps({ llm: new ExplodingLLM() }));
    expect(result.status).toBe('error');
    const errorEvent = events.find((event) => event.type === 'error');
    expect(errorEvent).toMatchObject({ message: 'provider socket reset', fatal: true });
    const session = store.getSession(sessionId)!;
    expect(session.status).toBe('error');
    expect(session.messages.at(-1)!.meta.error).toContain('provider socket reset');
    const completed = events.at(-1)!;
    expect(completed).toMatchObject({
      type: 'run_completed',
      status: 'error',
      error: 'provider socket reset',
    });
  });

  it('keeps emitting run_completed when persistence fails in the finally block', async () => {
    llm = new ScriptedLLM([{ text: 'saved?' }]);
    const throwing = new HarnessStore(':memory:');
    const throwaway = throwing.createSession({ title: 'throwaway' }).id;
    throwing.mergeStats = () => {
      throw new Error('database is closed');
    };
    throwing.updateSession = () => {
      throw new Error('database is closed');
    };
    const result = await runAgentLoop(deps({ store: throwing, sessionId: throwaway }));
    expect(result.status).toBe('error');
    expect(events.at(-1)).toMatchObject({ type: 'run_completed', status: 'error' });
    const errorEvent = events.find((event) => event.type === 'error');
    expect(errorEvent).toMatchObject({ message: 'database is closed' });
    throwing.close();
  });

  it('routes throw-before-loop failures through the run wrapper shape', async () => {
    const throwing = new HarnessStore(':memory:');
    const throwaway = throwing.createSession({ title: 'throwaway' }).id;
    throwing.appendMessage = () => {
      throw new Error('append failed');
    };
    const result = await runAgentLoop(deps({ store: throwing, sessionId: throwaway }));
    expect(result.status).toBe('error');
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });
});

describe('runAgentLoop history assembly', () => {
  it('sends the current prompt and system message to the LLM on a persisted first run', async () => {
    llm = new ScriptedLLM([{ text: '42' }]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');
    expect(llm.requests).toHaveLength(1);
    const roles = llm.requests[0]!.messages.map((message) => message.role);
    expect(roles[0]).toBe('system');
    expect(roles).toContain('user');
    const user = llm.requests[0]!.messages.find((message) => message.role === 'user');
    expect(user?.content).toBe('do the thing');
    expect(llm.requests[0]!.messages[0]!.content).toContain('You are Forge');
  });

  it('keeps prior persisted messages and appends the new prompt for follow-up runs', async () => {
    store.appendMessage(sessionId, 'user', 'first question');
    store.appendMessage(sessionId, 'assistant', 'first answer');
    llm = new ScriptedLLM([{ text: 'second answer' }]);
    await runAgentLoop(deps({ prompt: 'second question' }));
    const roles = llm.requests[0]!.messages.map((message) => message.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
    expect(llm.requests[0]!.messages.at(-1)!.content).toBe('second question');
    expect(llm.requests[0]!.messages[1]!.content).toBe('first question');
  });
});
