import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import { createSubagentRunner } from '@/lib/agent/subagent';
import { executeToolCall } from '@/lib/agent/tool-execution';
import { subagentTool } from '@/lib/tools/interactive';
import { getTool } from '@/lib/tools/registry';
import {
  BackgroundTaskQueue,
  deliverLateBackgroundResults,
  formatLateSubagentResult,
} from '@/lib/agent/background';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';
import type { ToolName, TokenUsage } from '@/lib/types';

const loopMock = vi.hoisted(() => ({ mode: 'actual' as 'actual' | 'future' | 'reject' }));

vi.mock('@/lib/agent/loop', async (importOriginal) => {
  const actual = (await importOriginal()) as { runAgentLoop: typeof runAgentLoop };
  return {
    ...actual,
    runAgentLoop: async (...args: Parameters<typeof actual.runAgentLoop>) => {
      if (loopMock.mode === 'future') {
        return {
          runId: 'mock-run',
          status: 'future_status',
          finalText: 'should not surface',
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          toolCalls: 0,
          turns: 1,
          durationMs: 1,
          costUsd: 0,
        } as never;
      }
      if (loopMock.mode === 'reject') {
        throw new Error('sensitive pre-loop rejection SECRET_REJECTION_VALUE');
      }
      return actual.runAgentLoop(...args);
    },
  };
});

interface ScriptedResponse {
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

beforeEach(() => {
  loopMock.mode = 'actual';
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-subfail-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
});

afterEach(() => {
  vi.useRealTimers();
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function makeRunner(
  llm: LLMClient,
  overrides: Partial<Parameters<typeof createSubagentRunner>[0]> = {},
) {
  return createSubagentRunner({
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
    maxHistoryChars: 160_000,
    ...overrides,
  });
}

function parentDeps(llm: LLMClient, runner: ReturnType<typeof makeRunner>): RunDeps {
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
    runSubagent: runner,
  };
}

describe('subagent failure propagation', () => {
  it('surfaces over-budget subagents as foreground tool errors', async () => {
    const marker = 'SECRET_PROMPT_MARKER ';
    const llm = new ScriptedLLM([
      {
        calls: [
          call('s1', 'subagent', {
            description: 'research',
            prompt: marker.repeat(10_000),
          }),
        ],
      },
      { text: 'parent final' },
    ]);
    const runner = makeRunner(llm);
    const result = await runAgentLoop(parentDeps(llm, runner));
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('parent final');
    const tool = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((item) => item.tool === 'subagent')!;
    expect(tool.status).toBe('error');
    expect(tool.result).toContain('Subagent failed.');
    expect(tool.result).not.toContain('finished without returning a summary');
    expect(tool.result).not.toContain('SECRET_PROMPT_MARKER');
  });

  it('isolates a turn-limited foreground subagent as a tool error so the parent continues', async () => {
    const llm = new ScriptedLLM([
      {
        calls: [
          call('s1', 'subagent', {
            description: 'research',
            prompt: 'loop forever',
            maxTurns: 2,
          }),
        ],
      },
      { calls: [call('r1', 'read_file', { path: 'missing.txt' })] },
      { calls: [call('r2', 'read_file', { path: 'missing.txt' })] },
      { text: 'parent final' },
    ]);
    const runner = makeRunner(llm, { allowedTools: new Set(['read_file']) });
    const result = await runAgentLoop(parentDeps(llm, runner));
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('parent final');
    const tool = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((item) => item.tool === 'subagent')!;
    expect(tool.status).toBe('error');
    expect(tool.result).toContain('Subagent stopped after reaching its turn limit.');
    expect(events.some((event) => event.type === 'error' && event.fatal)).toBe(false);
  });

  it('delivers over-budget background subagents as failed results', async () => {
    const llm = new ScriptedLLM([{ text: 'should not be used' }]);
    const runner = makeRunner(llm);
    const queue = new BackgroundTaskQueue();
    queue.start('research', () =>
      runner({ description: 'research', prompt: 'SECRET_PROMPT_MARKER '.repeat(10_000) }),
    );
    const [finished] = await queue.waitAll(5_000);
    expect(finished).toMatchObject({
      description: 'research',
      ok: false,
      result: 'Subagent failed.',
    });
    const delivered = formatLateSubagentResult(finished!);
    expect(delivered).toContain('[Background subagent failed] research');
    expect(delivered).not.toContain('SECRET_PROMPT_MARKER');
    expect(llm.requests).toHaveLength(0);
  });

  it('fails generic without leaking sensitive error-event text', async () => {
    const exploding: LLMClient = {
      async *stream(): AsyncGenerator<LLMChunk> {
        throw new Error('provider exploded with SECRET_ERROR_VALUE');
      },
    };
    const runner = makeRunner(exploding);
    await expect(runner({ description: 'd', prompt: 'p' })).rejects.toThrow('Subagent failed.');
    await expect(runner({ description: 'd', prompt: 'p' })).rejects.not.toThrow(
      'SECRET_ERROR_VALUE',
    );
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('maps aborted and max-turns statuses to generic failures', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const abortedRunner = makeRunner(new ScriptedLLM([{ text: 'x' }]), { signal: aborted.signal });
    await expect(abortedRunner({ description: 'd', prompt: 'p' })).rejects.toThrow(
      'Subagent was aborted.',
    );

    const toolLlm = new ScriptedLLM([
      { calls: [call('r1', 'read_file', { path: 'missing.txt' })] },
      { calls: [call('r2', 'read_file', { path: 'missing.txt' })] },
      { calls: [call('r3', 'read_file', { path: 'missing.txt' })] },
    ]);
    const maxRunner = makeRunner(toolLlm, { allowedTools: new Set(['read_file']) });
    await expect(maxRunner({ description: 'd', prompt: 'p', maxTurns: 2 })).rejects.toThrow(
      'Subagent stopped after reaching its turn limit.',
    );
  });

  it('fails an unexpected future status through the default mapping', async () => {
    loopMock.mode = 'future';
    try {
      const runner = makeRunner(new ScriptedLLM([{ text: 'x' }]));
      await expect(runner({ description: 'd', prompt: 'p' })).rejects.toThrow('Subagent failed.');
      const toolResult = await executeToolCall(
        {
          id: 'c-future',
          name: 'subagent',
          arguments: JSON.stringify({ description: 'd', prompt: 'p' }),
        },
        {
          deps: parentDeps(new ScriptedLLM([]), runner),
          runId: 'run-1',
          messageId: 'm1',
          toolMap: new Map([['subagent', getTool('subagent')]]),
          allowedTools: new Set(['subagent']),
          persist: false,
          todos: [],
          setTodos: () => undefined,
          captureSnapshot: () => undefined,
        },
      );
      expect(toolResult.history[0]?.content).toContain('Tool error: Subagent failed.');
      expect(toolResult.history[0]?.content).not.toContain('should not surface');
      expect(toolResult.history[0]?.content).not.toContain('finished without returning a summary');
    } finally {
      loopMock.mode = 'actual';
    }
  });

  it('converts pre-status runner rejections to generic failures in both paths', async () => {
    loopMock.mode = 'reject';
    try {
      const runner = makeRunner(new ScriptedLLM([{ text: 'x' }]));
      await expect(runner({ description: 'd', prompt: 'p' })).rejects.toThrow('Subagent failed.');
      await expect(runner({ description: 'd', prompt: 'p' })).rejects.not.toThrow(
        'SECRET_REJECTION_VALUE',
      );

      // A rejection landing after the parent signal aborted keeps the
      // aborted wording instead of the generic failure.
      const aborted = new AbortController();
      aborted.abort();
      const abortedRunner = makeRunner(new ScriptedLLM([{ text: 'x' }]), {
        signal: aborted.signal,
      });
      await expect(abortedRunner({ description: 'd', prompt: 'p' })).rejects.toThrow(
        'Subagent was aborted.',
      );

      const queue = new BackgroundTaskQueue();
      queue.start('rejecting', () => runner({ description: 'rejecting', prompt: 'p' }));
      const [finished] = await queue.waitAll(5_000);
      expect(finished).toMatchObject({ ok: false, result: 'Subagent failed.' });
      expect(formatLateSubagentResult(finished!)).not.toContain('SECRET_REJECTION_VALUE');
    } finally {
      loopMock.mode = 'actual';
    }
  });

  it('keeps the benign empty-success message for completed empty subagents', async () => {
    const runner = makeRunner(new ScriptedLLM([{ text: '' }]));
    const result = await subagentTool.execute(
      { description: 'd', prompt: 'p' },
      {
        sessionId,
        callId: 'c-empty',
        toolCallInstanceId: 'c-empty',
        workspace,
        dataDir: workspace,
        signal: new AbortController().signal,
        todos: [],
        emit: () => undefined,
        setTodos: () => undefined,
        askUser: async () => '',
        runSubagent: runner,
      },
    );
    expect(result.output).toBe('The subagent finished without returning a summary.');
  });

  it('delivers fast-settling aborted background tasks as failed results', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const runner = makeRunner(new ScriptedLLM([{ text: 'x' }]), { signal: aborted.signal });
    const queue = new BackgroundTaskQueue();
    queue.start('fast abort', () => runner({ description: 'fast abort', prompt: 'p' }));
    const [finished] = await queue.waitAll(5_000);
    expect(finished).toMatchObject({ ok: false, result: 'Subagent was aborted.' });
    const delivered = formatLateSubagentResult(finished!);
    expect(delivered).toContain('[Background subagent failed] fast abort');
    expect(delivered).not.toContain('Cancelled');
  });

  it('keeps late-delivery cancellation labelling for tasks cancelled after grace', async () => {
    vi.useFakeTimers();
    const queue = new BackgroundTaskQueue();
    queue.start(
      'slow task',
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('partial findings'), { once: true });
        }),
    );
    const appended: string[] = [];
    const promise = deliverLateBackgroundResults({
      tasks: queue,
      sessionId,
      signal: new AbortController().signal,
      secrets: () => [],
      appendUserMessage: (content) => appended.push(content),
      emit: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(31_000);
    await promise;
    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain('[Background subagent failed] slow task');
    expect(appended[0]).toContain('Cancelled after exceeding the post-run grace period');
    expect(appended[0]).toContain('partial findings');
  });
});

describe('subagent runner hook honoring', () => {
  it('fires no hooks for a plan-mode runner carrying empty plan hooks', async () => {
    // The parent subagent tool is permission-denied in plan mode, so hook
    // honoring is pinned here: the runner receives exactly the empty
    // hook lists the session runner computes for plan mode.
    fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed-content', 'utf8');
    const hookCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        hookCalls.push(String(input));
        return new Response('{}', { status: 200 });
      }),
    );
    try {
      const llm = new ScriptedLLM([
        { calls: [call('read-1', 'read_file', { path: 'seed.txt' })] },
        { text: 'read done' },
      ]);
      const runner = makeRunner(llm, {
        permissionMode: 'plan',
        allowedTools: new Set(['read_file']),
        hooks: { preToolUse: [], postToolUse: [], runEnd: [] },
      });
      const output = await runner({ description: 'reader', prompt: 'read the seed' });
      expect(output).toBe('read done');
      expect(hookCalls).toEqual([]);
      expect(JSON.stringify(llm.requests[1]?.messages ?? [])).toContain('seed-content');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
