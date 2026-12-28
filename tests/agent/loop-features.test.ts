import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { historyFromMessages, runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import { toProviderMessages } from '@/lib/agent/llm/shared';
import type { ToolDefinition } from '@/lib/tools/types';
import { BackgroundTaskQueue } from '@/lib/agent/background';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';
import type { TokenUsage, ToolName } from '@/lib/types';

interface ScriptedResponse {
  reasoning?: string;
  text?: string;
  calls?: ProviderToolCall[];
  usage?: TokenUsage;
}

class ScriptedLLM implements LLMClient {
  private index = 0;
  readonly requests: LLMRequest[] = [];

  constructor(private responses: ScriptedResponse[]) {}

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const response = this.responses[this.index] ?? { text: 'done' };
    this.index += 1;
    if (response.reasoning) yield { type: 'reasoning', delta: response.reasoning };
    if (response.text) yield { type: 'text', delta: response.text };
    for (const call of response.calls ?? []) yield { type: 'tool_call', call };
    yield {
      type: 'usage',
      usage: response.usage ?? { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    };
    yield { type: 'finish', reason: 'stop' };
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
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-loop2-'));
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

describe('workspace snapshots (gap 4)', () => {
  it('records a snapshot when a tool changes a file', async () => {
    fs.writeFileSync(path.join(workspace, 'seed.txt'), 'before content', 'utf8');
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'seed.txt', content: 'after content' })] },
      { text: 'wrote it' },
    ]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');

    const snapshots = store.listSnapshots(sessionId);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.files).toEqual([
      { path: 'seed.txt', existed: true, content: 'before content' },
    ]);
    expect(fs.readFileSync(path.join(workspace, 'seed.txt'), 'utf8')).toBe('after content');
  });

  it('records deletions and creations, and restore replays them in reverse', async () => {
    fs.writeFileSync(path.join(workspace, 'victim.txt'), 'victim', 'utf8');
    llm = new ScriptedLLM([
      {
        calls: [
          call('c1', 'write_file', { path: 'victim.txt', content: 'destroyed' }),
          call('c2', 'write_file', { path: 'fresh.txt', content: 'created' }),
        ],
      },
      { text: 'done' },
    ]);
    await runAgentLoop(deps());

    const snapshots = store.listSnapshots(sessionId);
    expect(snapshots).toHaveLength(1);
    const files = snapshots[0]!.files;
    expect(files).toContainEqual({ path: 'victim.txt', existed: true, content: 'victim' });
    expect(files).toContainEqual({ path: 'fresh.txt', existed: false, content: null });

    // Simulate the rewind endpoint's restore step.
    const { restoreSnapshotFiles } = await import('@/lib/agent/snapshots');
    const report = restoreSnapshotFiles(workspace, snapshots[0]!.files);
    expect(report.restored).toBe(1);
    expect(report.removed).toBe(1);
    expect(fs.readFileSync(path.join(workspace, 'victim.txt'), 'utf8')).toBe('victim');
    expect(fs.existsSync(path.join(workspace, 'fresh.txt'))).toBe(false);
  });

  it('stores no snapshot for read-only turns', async () => {
    llm = new ScriptedLLM([{ calls: [call('c1', 'list_dir', {})] }, { text: 'listed' }]);
    await runAgentLoop(deps());
    expect(store.listSnapshots(sessionId)).toHaveLength(0);
  });
});

describe('mid-run steering (gap 7)', () => {
  it('injects queued messages between turns and persists them', async () => {
    llm = new ScriptedLLM([{ calls: [call('c1', 'list_dir', {})] }, { text: 'adjusted' }]);
    // The real registry drain is stateful: each message is delivered once.
    let drained = false;
    const result = await runAgentLoop(
      deps({
        drainQueuedMessages: () => {
          if (drained) return [];
          drained = true;
          return ['stop, use plan mode instead'];
        },
      }),
    );
    expect(result.status).toBe('completed');

    const userMessages = events.filter((event) => event.type === 'user_message');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      content: 'stop, use plan mode instead',
      synthetic: false,
    });

    // The model's second request saw the steering message as user history.
    const secondRequest = llm.requests[1]!;
    expect(
      secondRequest.messages.some(
        (message) => message.role === 'user' && message.content === 'stop, use plan mode instead',
      ),
    ).toBe(true);

    // Persisted as a normal user message for transcript continuity.
    const detail = store.getSession(sessionId)!;
    expect(detail.messages).toContainEqual(
      expect.objectContaining({ role: 'user', content: 'stop, use plan mode instead' }),
    );
  });

  it('persists no prompt when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    llm = new ScriptedLLM([{ text: 'should not run' }]);
    const result = await runAgentLoop(deps({ signal: controller.signal }));
    expect(result.status).toBe('aborted');
    expect(events.some((event) => event.type === 'run_started')).toBe(false);
    const contents = store.getSession(sessionId)!.messages.map((message) => message.content);
    expect(contents).not.toContain('do the thing');
  });

  it('delivers steering queued during the final text turn as another turn', async () => {
    llm = new ScriptedLLM([{ text: 'first answer' }, { text: 'second answer' }]);
    let drains = 0;
    const result = await runAgentLoop(
      deps({
        drainQueuedMessages: () => {
          drains += 1;
          return drains === 2 ? ['steer during final turn'] : [];
        },
      }),
    );
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('second answer');
    expect(llm.requests).toHaveLength(2);
    expect(
      llm.requests[1]!.messages.some(
        (message) => message.role === 'user' && message.content === 'steer during final turn',
      ),
    ).toBe(true);
    const detail = store.getSession(sessionId)!;
    expect(detail.messages).toContainEqual(
      expect.objectContaining({ role: 'user', content: 'steer during final turn' }),
    );
  });

  it('emits unpersisted user_message events for non-persist runs', async () => {
    llm = new ScriptedLLM([{ text: 'ok' }]);
    // The production drain is destructive (registry-backed): one delivery.
    let drained = false;
    await runAgentLoop(
      deps({
        persist: false,
        drainQueuedMessages: () => {
          if (drained) return [];
          drained = true;
          return ['note'];
        },
      }),
    );
    const userMessages = events.filter((event) => event.type === 'user_message');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({ content: 'note', messageId: null });
  });
});

describe('background subagents (gap 7)', () => {
  it('delivers finished background results as synthetic user messages', async () => {
    llm = new ScriptedLLM([{ calls: [call('c1', 'list_dir', {})] }, { text: 'aware of result' }]);
    const background = new BackgroundTaskQueue();
    background.start('research the flaky test', async () => 'ROOT CAUSE FOUND');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const result = await runAgentLoop(deps({ backgroundSubagents: background }));
    expect(result.status).toBe('completed');

    const injected = events.filter((event) => event.type === 'user_message');
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ synthetic: true });

    const secondRequest = llm.requests[1]!;
    const body = secondRequest.messages.find(
      (message) => message.role === 'user' && message.content.includes('ROOT CAUSE FOUND'),
    );
    expect(body?.content).toContain('[Background subagent completed] research the flaky test');
  });

  it('reports failed background subagents with the error text', async () => {
    llm = new ScriptedLLM([{ text: 'noted' }]);
    const background = new BackgroundTaskQueue();
    background.start('doomed research', async () => {
      throw new Error('context overflow');
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runAgentLoop(deps({ backgroundSubagents: background }));
    const injected = events.filter((event) => event.type === 'user_message');
    expect(injected[0]).toMatchObject({
      synthetic: true,
      messageId: expect.any(String),
    });
    expect((injected[0] as { content: string }).content).toContain('[Background subagent failed]');
    expect((injected[0] as { content: string }).content).toContain('context overflow');
  });
});

describe('approval comments (gap 9)', () => {
  it('feeds a denial comment back as the tool result', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'x.txt', content: 'nope' })] },
      { text: 'understood' },
    ]);
    await runAgentLoop(
      deps({
        permissionMode: 'default',
        requestApproval: async () => ({ decision: 'deny', comment: 'not this file' }) as const,
      }),
    );
    const denied = events.find(
      (event) => event.type === 'tool_result' && event.tool === 'write_file',
    );
    expect(denied).toMatchObject({ status: 'denied' });
    expect((denied as { output: string }).output).toContain(
      'Permission denied by the user: not this file',
    );

    const detail = store.getSession(sessionId)!;
    const assistant = detail.messages.find((message) => message.role === 'assistant')!;
    expect(assistant.toolCalls[0]!.status).toBe('denied');
  });

  it('attaches an approval comment to the conversation as a note', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'ok.txt', content: 'yes' })] },
      { text: 'did it' },
    ]);
    await runAgentLoop(
      deps({
        permissionMode: 'default',
        requestApproval: async () =>
          ({ decision: 'allow', comment: 'go ahead, but keep it small' }) as const,
      }),
    );
    expect(fs.existsSync(path.join(workspace, 'ok.txt'))).toBe(true);
    const secondRequest = llm.requests[1]!;
    expect(
      secondRequest.messages.some(
        (message) =>
          message.role === 'user' &&
          message.content.includes('[Note attached to your approval of write_file] go ahead'),
      ),
    ).toBe(true);
  });
});

describe('cost tracking (gap 8)', () => {
  it('accumulates cost from published pricing and persists it', async () => {
    llm = new ScriptedLLM([
      {
        text: 'cheap',
        usage: { promptTokens: 1_000_000, completionTokens: 1_000_000, totalTokens: 2_000_000 },
      },
    ]);
    const result = await runAgentLoop(deps({ providerId: 'openai', model: 'gpt-6.2-sol' }));
    // 1M prompt tokens crosses the GPT-6.2 Sol long-context threshold, so
    // the whole request bills at the long-context rates (4 in, 15 out).
    expect(result.costUsd).toBeCloseTo(4 + 15, 10);
    expect(store.getSession(sessionId)!.stats.costUsd).toBeCloseTo(19, 10);

    const completed = events.find((event) => event.type === 'run_completed');
    expect((completed as { stats: { costUsd: number } }).stats.costUsd).toBeCloseTo(19, 10);
  });

  it('stays at zero when pricing is unknown', async () => {
    llm = new ScriptedLLM([{ text: 'mystery' }]);
    const result = await runAgentLoop(deps({ providerId: 'unknown', model: 'mystery-model' }));
    expect(result.costUsd).toBe(0);
  });

  it('routes compaction through smallModel when configured', async () => {
    llm = new ScriptedLLM([
      { text: 'long answer', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
    ]);
    const seenModels: string[] = [];
    const tracked: LLMClient = {
      async *stream(request) {
        seenModels.push(request.model);
        yield* llm.stream(request);
      },
    };

    // Force compaction by seeding enough history that the cut lands past the
    // keepRecent window, and let the loop build its own summarizer (no seam).
    for (let i = 0; i < 16; i += 1) {
      store.appendMessage(sessionId, 'user', `old question ${i} with some padding text`);
      store.appendMessage(sessionId, 'assistant', `old answer ${i} with more padding text here`);
    }
    const result = await runAgentLoop(
      deps({
        llm: tracked,
        summarizer: undefined,
        smallModel: 'glm-5.3-flash',
        maxHistoryChars: 5500,
      }),
    );
    expect(result.status).toBe('completed');
    // The first call was the summarizer using the cheap model, before the
    // main call with the session model.
    expect(seenModels[0]).toBe('glm-5.3-flash');
    expect(seenModels).toContain('test-model');
  });
});

describe('compaction event redaction', () => {
  function seedCompactionHistory(): void {
    for (let index = 0; index < 5; index += 1) {
      store.appendMessage(sessionId, 'user', `old-large-${index} ${'z'.repeat(2_000)}`);
      store.appendMessage(sessionId, 'assistant', `old-reply-${index} ${'y'.repeat(2_000)}`);
    }
    for (let index = 0; index < 15; index += 1) {
      store.appendMessage(
        sessionId,
        index % 2 === 0 ? 'user' : 'assistant',
        `small-${index} with a little padding`,
      );
    }
  }

  it('redacts the emitted summary while history keeps the raw text', async () => {
    const secret = 'compactionemitsecret99';
    seedCompactionHistory();
    llm = new ScriptedLLM([{ text: 'final answer' }]);
    const result = await runAgentLoop(
      deps({
        summarizer: async () => `condensed ${secret} summary`,
        secrets: [secret],
        maxHistoryChars: 20_000,
      }),
    );
    expect(result.status).toBe('completed');
    const event = events.find((item) => item.type === 'compaction') as
      | {
          summary: string;
        }
      | undefined;
    expect(event).toBeDefined();
    expect(event!.summary).not.toContain(secret);
    expect(event!.summary).toContain('[redacted]');
    // The model-facing history candidate keeps the raw summary.
    const historyText = JSON.stringify(llm.requests[0]?.messages ?? []);
    expect(historyText).toContain(secret);
  });

  it('leaves no fragment of a secret crossing the 4,000 and 8,000 caps', async () => {
    const secret = `SECRET${'x'.repeat(5_000)}`;
    seedCompactionHistory();
    llm = new ScriptedLLM([{ text: 'final answer' }]);
    const summary = `${'A'.repeat(3_900)}${secret}${'B'.repeat(1_000)}`;
    const result = await runAgentLoop(
      deps({ summarizer: async () => summary, secrets: [secret], maxHistoryChars: 20_000 }),
    );
    expect(result.status).toBe('completed');
    const event = events.find((item) => item.type === 'compaction') as
      | {
          summary: string;
        }
      | undefined;
    expect(event).toBeDefined();
    expect(event!.summary).not.toContain('SECRET');
    expect(event!.summary).not.toContain(secret.slice(0, 2_000));
    expect(event!.summary).toContain('[redacted]');
    expect(event!.summary.length).toBeLessThanOrEqual(4_000);
    const historyText = JSON.stringify(llm.requests[0]?.messages ?? []);
    expect(historyText).toContain('SECRET');
  });
});

describe('assistant_end argument redaction', () => {
  it('masks generic assignments in credential-path arguments', async () => {
    const hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const content = `MY_SETTING=opaque-value-123\nENCRYPTION_KEY=${hex}`;
    llm = new ScriptedLLM([
      { calls: [call('w1', 'write_file', { path: '.env', content })] },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ secrets: [] }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as {
      toolCalls: Array<{ arguments: string }>;
    };
    expect(JSON.stringify(assistantEnd.toolCalls)).not.toContain('opaque-value-123');
    expect(JSON.stringify(assistantEnd.toolCalls)).not.toContain(hex);
    expect(fs.readFileSync(path.join(workspace, '.env'), 'utf8')).toBe(content);
  });

  it('omits malformed credential-path arguments instead of forwarding them', async () => {
    const hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    llm = new ScriptedLLM([
      {
        calls: [
          {
            id: 'w-bad',
            name: 'write_file',
            arguments: `{"path":".env","content":"MY_SETTING=opaque-value-123 ENCRYPTION_KEY=${hex}`,
          },
          { id: 'w-arr', name: 'write_file', arguments: '["opaque-value-123"]' },
          { id: 'w-null', name: 'write_file', arguments: 'null' },
        ],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ secrets: [] }));
    expect(result.status).toBe('completed');
    const assistantEnd = events.find((event) => event.type === 'assistant_end') as {
      toolCalls: Array<{ arguments: string }>;
    };
    for (const toolCall of assistantEnd.toolCalls) {
      expect(toolCall.arguments).toBe('[redacted] malformed tool arguments omitted');
    }
  });
});

describe('HTTP hooks in the loop (gap 2)', () => {
  it('blocks a tool call when preToolUse denies', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'blocked.txt', content: 'x' })] },
      { text: 'fine' },
    ]);
    const hookCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    await runAgentLoop(
      deps({
        hooks: { preToolUse: ['http://hook/guard'], postToolUse: [], runEnd: [] },
        hookFetch: async (input, init) => {
          hookCalls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ decision: 'deny', reason: 'protected file' }),
          } as Response;
        },
      }),
    );
    expect(fs.existsSync(path.join(workspace, 'blocked.txt'))).toBe(false);
    expect(hookCalls[0]!.body).toMatchObject({ tool: 'write_file', callId: 'c1' });
    const denied = events.find((event) => event.type === 'tool_result');
    expect(denied).toMatchObject({ status: 'denied' });
    expect((denied as { output: string }).output).toContain('protected file');
  });

  it('fires postToolUse with the result and runEnd with the stats', async () => {
    llm = new ScriptedLLM([{ calls: [call('c1', 'list_dir', {})] }, { text: 'all done' }]);
    const bodies: Array<Record<string, unknown>> = [];
    await runAgentLoop(
      deps({
        hooks: { preToolUse: [], postToolUse: ['http://hook/after'], runEnd: ['http://hook/end'] },
        hookFetch: async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return { ok: true, status: 200, text: async () => '{}' } as Response;
        },
      }),
    );
    const post = bodies.find((body) => body.event === 'postToolUse');
    const end = bodies.find((body) => body.event === 'runEnd');
    expect(post).toMatchObject({ tool: 'list_dir', status: 'success' });
    expect(end).toMatchObject({ status: 'completed' });
    expect((end as { stats: { toolCalls: number; costUsd: number } }).stats.toolCalls).toBe(1);
  });
});

describe('error normalization', () => {
  it('reports non-Error throws from the approval pipeline', async () => {
    llm = new ScriptedLLM([{ calls: [call('c1', 'write_file', { path: 'x.txt', content: 'x' })] }]);
    const result = await runAgentLoop(
      deps({
        permissionMode: 'default',
        requestApproval: (async () => {
          throw 'a plain string failure';
        }) as never,
      }),
    );
    expect(result.status).toBe('error');
    const error = events.find((event) => event.type === 'error');
    expect((error as { message: string }).message).toBe('a plain string failure');
    const session = store.getSession(sessionId)!;
    expect(session.status).toBe('error');
  });
});

describe('loop edge branches', () => {
  it('defaults subagent turns when maxTurns is not provided', async () => {
    llm = new ScriptedLLM([{ text: 'sub text' }]);
    const result = await runAgentLoop(deps({ isSubagent: true, persist: false }));
    expect(result.status).toBe('completed');
    expect(result.turns).toBe(1);
  });

  it('runs tools without persistence and skips snapshots', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'unpersisted.txt', content: 'x' })] },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps({ persist: false }));
    expect(result.status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'unpersisted.txt'))).toBe(true);
    expect(events.some((event) => event.type === 'tool_result')).toBe(true);
    // Nothing persisted: no messages, no snapshots.
    expect(store.getSession(sessionId)!.messages).toHaveLength(0);
    expect(store.listSnapshots(sessionId)).toHaveLength(0);
  });

  it('reports tool executors that throw non-Error values', async () => {
    const exploder: ToolDefinition = {
      name: 'exploder' as ToolName,
      label: 'Exploder',
      description: 'Throws a plain string.',
      risk: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        throw 'boom-string';
      },
    };
    llm = new ScriptedLLM([{ calls: [call('c1', 'exploder', {})] }, { text: 'moved on' }]);
    const result = await runAgentLoop(deps({ dynamicTools: [exploder] }));
    expect(result.status).toBe('completed');
    const failed = events.find(
      (event) => event.type === 'tool_result' && (event as { tool: string }).tool === 'exploder',
    );
    expect((failed as { output: string }).output).toContain('boom-string');
  });

  it('normalizes nullish tool rejections to Unknown tool error', async () => {
    const nullish: ToolDefinition = {
      name: 'nullish' as ToolName,
      label: 'Nullish',
      description: 'Rejects with null.',
      risk: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => Promise.reject(null),
    };
    llm = new ScriptedLLM([{ calls: [call('c1', 'nullish', {})] }, { text: 'moved on' }]);
    const result = await runAgentLoop(deps({ dynamicTools: [nullish] }));
    expect(result.status).toBe('completed');
    const failed = events.find(
      (event) => event.type === 'tool_result' && (event as { tool: string }).tool === 'nullish',
    );
    expect((failed as { output: string }).output).toContain('Unknown tool error');
  });

  it('treats empty model responses as completed runs with no final text', async () => {
    llm = new ScriptedLLM([{ text: '' }]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('');
  });

  it('marks aborted runs when an error races the abort signal', async () => {
    const controller = new AbortController();
    llm = new ScriptedLLM([{ calls: [call('c1', 'write_file', { path: 'x.txt', content: 'x' })] }]);
    const result = await runAgentLoop(
      deps({
        permissionMode: 'default',
        signal: controller.signal,
        requestApproval: (async () => {
          controller.abort();
          throw 'approval pipeline exploded';
        }) as never,
      }),
    );
    expect(result.status).toBe('aborted');
  });

  it('handles a vanished session when reporting run errors', async () => {
    llm = new ScriptedLLM([{ text: 'dying' }]);
    const inner = llm.stream.bind(llm);
    llm.stream = async function* dying(request: LLMRequest) {
      for await (const chunk of inner(request)) {
        if (chunk.type === 'text') {
          // The session disappears while the turn is streaming; the next
          // internal store write fails and the run reports the error.
          store.deleteSession(sessionId);
          throw new Error('session row vanished mid-run');
        }
        yield chunk;
      }
    };
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('error');
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });

  it('parses tool calls with empty argument strings', async () => {
    llm = new ScriptedLLM([
      { calls: [{ id: 'e1', name: 'list_dir', arguments: '' }] },
      { text: 'ok' },
    ]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');
    expect(result.toolCalls).toBe(1);
  });

  it('keeps persisted assistant messages that carry only tool calls', async () => {
    // An assistant row with empty content but recorded tool calls must stay
    // in rebuilt history so the tool result has its message anchor.
    const assistant = store.appendMessage(sessionId, 'assistant', '');
    const record = store.addToolCall({
      sessionId,
      messageId: assistant.id,
      id: 'anchored-1',
      tool: 'bash',
      args: { command: 'echo hi' },
    });
    store.updateToolCall(record.id, { status: 'success', result: 'hi' });
    store.appendMessage(sessionId, 'user', 'continue');

    llm = new ScriptedLLM([{ text: 'acknowledged' }]);
    const result = await runAgentLoop(deps());
    expect(result.status).toBe('completed');
    const firstRequest = llm.requests[0]!;
    const anchored = firstRequest.messages.find(
      (message) => message.role === 'tool' && message.toolCallId === 'anchored-1',
    );
    expect(anchored).toBeDefined();
  });

  it('lets preToolUse hooks pass calls through without blocking', async () => {
    llm = new ScriptedLLM([
      { calls: [call('c1', 'write_file', { path: 'allowed.txt', content: 'yes' })] },
      { text: 'done' },
    ]);
    const hookCalls: Array<Record<string, unknown>> = [];
    await runAgentLoop(
      deps({
        permissionMode: 'auto',
        hooks: { preToolUse: ['http://hook/observe'], postToolUse: [], runEnd: [] },
        hookFetch: async (_input, init) => {
          hookCalls.push(JSON.parse(String(init?.body)));
          return { ok: true, status: 200, text: async () => '{}' } as Response;
        },
      }),
    );
    expect(fs.existsSync(path.join(workspace, 'allowed.txt'))).toBe(true);
    expect(hookCalls[0]).toMatchObject({ event: 'preToolUse', tool: 'write_file' });
    expect(hookCalls[0]).toHaveProperty('runId');
    expect(hookCalls[0]).toHaveProperty('sessionId');
  });
});

describe('persist without a store', () => {
  it('returns an error result and one run_completed when persist is true without a store', async () => {
    const result = await runAgentLoop(deps({ store: undefined, persist: true }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('persist requires store');
    expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'run_completed')).toHaveLength(1);
    expect(store.getSession(sessionId)!.messages).toHaveLength(0);
  });

  it('leaves the terminal event to the caller when emitRunCompleted is false', async () => {
    const result = await runAgentLoop(
      deps({ store: undefined, persist: true, emitRunCompleted: false }),
    );
    expect(result.status).toBe('error');
    expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'run_completed')).toHaveLength(0);
  });
});

describe('provider reasoning replay (DeepSeek reasoning_content)', () => {
  it('carries streamed reasoning into the next request, persists it redacted, and never emits it', async () => {
    const secret = 'loopreasoningsecret99';
    const reasoning = `plan the ls run with ${secret} noted`;
    llm = new ScriptedLLM([
      { reasoning, text: 'working', calls: [call('c1', 'bash', { command: 'ls' })] },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(
      deps({ providerId: 'deepseek', model: 'deepseek-flash', secrets: [secret] }),
    );
    expect(result.status).toBe('completed');

    // In-run history keeps the original reasoning on the assistant
    // tool_calls message, ahead of its tool result.
    const secondRequest = llm.requests[1]!;
    const assistantIndex = secondRequest.messages.findIndex(
      (message) => message.role === 'assistant' && message.toolCalls?.length,
    );
    expect(secondRequest.messages[assistantIndex]).toMatchObject({ reasoningContent: reasoning });
    expect(secondRequest.messages[assistantIndex + 1]).toMatchObject({ role: 'tool' });
    const serialized = toProviderMessages(secondRequest.messages, { echoReasoningContent: true });
    expect(serialized[assistantIndex]).toMatchObject({ reasoning_content: reasoning });
    expect(serialized[assistantIndex]!.tool_calls?.[0]!.id).toBe('c1');

    // The persisted copy is redacted at the same boundary as visible text.
    const stored = store.getSession(sessionId)!;
    const persisted = stored.messages.find((message) => message.meta.reasoningContent);
    expect(persisted?.meta.reasoningContent).toContain('[redacted]');
    expect(persisted?.meta.reasoningContent).not.toContain(secret);
    expect(persisted?.content).toBe('working');

    // Reload rebuild carries the persisted (redacted) reasoning forward.
    const rebuilt = historyFromMessages(stored.messages, [secret]);
    const rebuiltAssistant = rebuilt.find((message) => message.reasoningContent);
    expect(rebuiltAssistant?.reasoningContent).toBe(persisted?.meta.reasoningContent);

    // Reasoning never reaches events or visible text.
    expect(JSON.stringify(events)).not.toContain('plan the ls run');
    expect(JSON.stringify(events)).not.toContain('reasoningContent');
    expect(result.finalText).toBe('done');
  });
});
