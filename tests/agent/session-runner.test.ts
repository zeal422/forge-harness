import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import {
  abortSessionRun,
  getPendingInteractions,
  isSessionRunning,
  startSessionRun,
} from '@/lib/agent/session-runner';
import { getRunRegistry } from '@/lib/agent/run-registry';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';
import type { ProviderToolCall } from '@/lib/agent/types';
import { ProviderError } from '@/lib/providers/types';

interface ScriptedResponse {
  text?: string;
  calls?: ProviderToolCall[];
}

class ScriptedLLM implements LLMClient {
  private index = 0;

  constructor(private responses: ScriptedResponse[]) {}

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    const response = this.responses[this.index] ?? { text: 'done' };
    this.index += 1;
    if (request.signal.aborted) throw new Error('Aborted');
    if (response.text) yield { type: 'text', delta: response.text };
    for (const call of response.calls ?? []) yield { type: 'tool_call', call };
    yield {
      type: 'usage',
      usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
    };
    yield { type: 'finish', reason: response.calls?.length ? 'tool_calls' : 'stop' };
  }
}

class SlowLLM implements LLMClient {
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

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-runner-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'glm-4-plus' }).id;
  events = [];
});

afterEach(() => {
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function emit(event: AgentEvent): void {
  events.push(event);
}

describe('startSessionRun', () => {
  it('runs the loop with the injected client and persists the run', async () => {
    const result = await startSessionRun({
      sessionId,
      prompt: 'say hi',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () => new ScriptedLLM([{ text: 'hello from the fake provider' }]),
    });
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('hello from the fake provider');
    const session = store.getSession(sessionId)!;
    expect(session.messages.map((message) => message.content)).toEqual([
      'say hi',
      'hello from the fake provider',
    ]);
    expect(session.stats.totalTokens).toBe(14);
    expect(isSessionRunning(sessionId)).toBe(false);
    const types = events.map((event) => event.type);
    expect(types[0]).toBe('run_started');
    expect(types.at(-1)).toBe('run_completed');
  });

  it('records the requested provider and model on the session', async () => {
    await startSessionRun({
      sessionId,
      prompt: 'use another provider',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      emit,
      store,
      workspace,
      llmFactory: async () => new ScriptedLLM([{ text: 'ok' }]),
    });
    const session = store.getSession(sessionId)!;
    expect(session.providerId).toBe('deepseek');
    expect(session.model).toBe('deepseek-chat');
  });

  it('emits a clear failure when the provider is not authenticated', async () => {
    const result = await startSessionRun({
      sessionId,
      prompt: 'who am I',
      emit,
      store,
      workspace,
      llmFactory: async () => {
        throw new ProviderError(
          'No credentials for DeepSeek. set DEEPSEEK_API_KEY or add an API key in the Providers panel.',
          'deepseek',
          'PROVIDER_NOT_AUTHENTICATED',
        );
      },
    });
    expect(result.status).toBe('error');
    const types = events.map((event) => event.type);
    expect(types).toEqual(['error', 'run_completed']);
    const completed = events.find((event) => event.type === 'run_completed') as {
      error?: string;
      status: string;
    };
    expect(completed.status).toBe('error');
    expect(completed.error).toContain('DEEPSEEK_API_KEY');
    expect(isSessionRunning(sessionId)).toBe(false);
  });

  it('supports the approval lifecycle through the registry', async () => {
    const registry = getRunRegistry();
    const runPromise = startSessionRun({
      sessionId,
      prompt: 'write a file',
      permissionMode: 'default',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () =>
        new ScriptedLLM([
          {
            calls: [
              {
                id: 'c1',
                name: 'write_file',
                arguments: JSON.stringify({ path: 'x.txt', content: 'hi' }),
              },
            ],
          },
          { text: 'wrote it' },
        ]),
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(isSessionRunning(sessionId)).toBe(true);
    const pendingApproval = getPendingInteractions(sessionId).approvals[0]!;
    registry.resolveApproval(
      sessionId,
      pendingApproval.callId,
      pendingApproval.interactionId,
      'allow',
    );
    const result = await runPromise;
    expect(result.status).toBe('completed');
    expect(store.getSession(sessionId)!.messages[1]!.toolCalls[0]!.status).toBe('success');
    expect(fs.existsSync(path.join(workspace, 'x.txt'))).toBe(true);
  });

  it('aborts a running run through the registry', async () => {
    const runPromise = startSessionRun({
      sessionId,
      prompt: 'long task',
      emit,
      store,
      workspace,
      llmFactory: async () => new SlowLLM(),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(abortSessionRun(sessionId)).toBe(true);
    const result = await runPromise;
    expect(result.status).toBe('aborted');
    expect(isSessionRunning(sessionId)).toBe(false);
  });

  it('scopes abort to the owning run id', async () => {
    const first = startSessionRun({
      sessionId,
      prompt: 'first',
      emit,
      store,
      workspace,
      llmFactory: async () => new SlowLLM(),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(abortSessionRun(sessionId, 'not-the-run')).toBe(false);
    expect(isSessionRunning(sessionId)).toBe(true);
    expect(abortSessionRun(sessionId)).toBe(true);
    expect((await first).status).toBe('aborted');

    const second = startSessionRun({
      sessionId,
      prompt: 'second',
      emit,
      store,
      workspace,
      llmFactory: async () => new SlowLLM(),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(abortSessionRun(sessionId, 'stale-run-id')).toBe(false);
    expect(isSessionRunning(sessionId)).toBe(true);
    expect(abortSessionRun(sessionId)).toBe(true);
    expect((await second).status).toBe('aborted');
  });

  it('rejects unknown sessions', async () => {
    await expect(
      startSessionRun({
        sessionId: 'missing',
        prompt: 'x',
        emit,
        store,
        workspace,
        llmFactory: async () => new ScriptedLLM([]),
      }),
    ).rejects.toThrow(/Session not found/);
  });
});

describe('startSessionRun nested approvals', () => {
  it('bubbles subagent approval requests to the parent registry', async () => {
    const registry = getRunRegistry();
    const runPromise = startSessionRun({
      sessionId,
      prompt: 'delegate write',
      permissionMode: 'default',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () =>
        new ScriptedLLM([
          {
            calls: [
              {
                id: 'sub-1',
                name: 'subagent',
                arguments: JSON.stringify({
                  description: 'write',
                  prompt: 'write the file',
                }),
              },
            ],
          },
          {
            calls: [
              {
                id: 'nested-write',
                name: 'write_file',
                arguments: JSON.stringify({ path: 'nested.txt', content: 'from subagent' }),
              },
            ],
          },
          { text: 'nested finished' },
          { text: 'parent finished' },
        ]),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // The parent subagent call itself asks first, then the nested write asks.
    expect(getPendingInteractions(sessionId).approvals[0]!.callId).toBe('sub-1');
    const subPending = getPendingInteractions(sessionId).approvals[0]!;
    registry.resolveApproval(sessionId, subPending.callId, subPending.interactionId, 'allow');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const nested = getPendingInteractions(sessionId).approvals;
    expect(nested).toHaveLength(1);
    expect(nested[0]!.callId).toBe('nested-write');
    expect(events.filter((event) => event.type === 'approval_required')).toHaveLength(2);
    registry.resolveApproval(sessionId, nested[0]!.callId, nested[0]!.interactionId, 'allow');
    const result = await runPromise;
    expect(result.status).toBe('completed');
    const files = fs.readdirSync(workspace);
    expect(files).toContain('nested.txt');
  });
});

describe('startSessionRun ask flow', () => {
  it('parks the run until the user answers', async () => {
    const registry = getRunRegistry();
    const runPromise = startSessionRun({
      sessionId,
      prompt: 'ask me something',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () =>
        new ScriptedLLM([
          {
            calls: [
              {
                id: 'ask-1',
                name: 'ask_user',
                arguments: JSON.stringify({ question: 'Proceed?', options: ['yes', 'no'] }),
              },
            ],
          },
          { text: 'Proceeding.' },
        ]),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(getPendingInteractions(sessionId).questions).toHaveLength(1);
    expect(events.some((event) => event.type === 'question')).toBe(true);
    const pendingQuestion = getPendingInteractions(sessionId).questions[0]!;
    registry.answerQuestion(
      sessionId,
      pendingQuestion.callId,
      pendingQuestion.interactionId,
      'yes',
    );
    const result = await runPromise;
    expect(result.status).toBe('completed');
    const tool = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((call) => call.tool === 'ask_user');
    expect(tool?.status).toBe('success');
  });
});

describe('startSessionRun subagent flow', () => {
  it('delegates to a nested loop with the same client', async () => {
    const result = await startSessionRun({
      sessionId,
      prompt: 'delegate research',
      permissionMode: 'auto',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () =>
        new ScriptedLLM([
          {
            calls: [
              {
                id: 'c1',
                name: 'subagent',
                arguments: JSON.stringify({
                  description: 'inspect',
                  prompt: 'look around and summarize',
                }),
              },
            ],
          },
          { text: 'nested findings' },
          { text: 'parent done' },
        ]),
    });
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('parent done');
    const tool = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((call) => call.tool === 'subagent');
    expect(tool?.status).toBe('success');
    expect(tool?.result).toContain('nested findings');
    const logs = events.filter((event) => event.type === 'subagent_log');
    expect(logs).toHaveLength(2);
  });
});

describe('pending interaction rehydration', () => {
  it('masks args and reason with a secret configured while approval is unresolved', async () => {
    const secret = 'pendingenvsecret123';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    delete process.env.FORGE_ACCESS_TOKEN;
    const registry = getRunRegistry();
    registry.start(sessionId, 'r-env-pending');
    try {
      const promise = registry.requestApproval(
        sessionId,
        {
          callId: 'c-env-pending',
          interactionId: 'int-c-env-pending',
          toolCallInstanceId: 'inst-c-env-pending',
          tool: 'bash',
          args: { command: `deploy ${secret}` },
          reason: `approve deploy ${secret}`,
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      // The credential is configured only after the approval is pending:
      // response-time collection in getPendingInteractions must mask it.
      process.env.FORGE_ACCESS_TOKEN = secret;
      const pending = getPendingInteractions(sessionId);
      expect(JSON.stringify(pending.approvals[0]!.args)).not.toContain(secret);
      expect(pending.approvals[0]!.reason).not.toContain(secret);
      expect(
        registry.resolveApproval(sessionId, 'c-env-pending', 'int-c-env-pending', 'allow'),
      ).toBe(true);
      await expect(promise).resolves.toEqual({ decision: 'allow' });
    } finally {
      registry.finish(sessionId, 'completed');
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('redacts pending questions configured after registration', async () => {
    const secret = 'pendingquestionenvsec99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    delete process.env.FORGE_ACCESS_TOKEN;
    const registry = getRunRegistry();
    registry.start(sessionId, 'r-question-pending');
    try {
      const promise = registry.requestQuestion(
        sessionId,
        {
          callId: 'q-env-pending',
          interactionId: 'int-q-env-pending',
          toolCallInstanceId: 'inst-q-env-pending',
          question: `which ${secret}?`,
          options: [`opt ${secret}`],
          optionIds: ['oid-1'],
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
        [`opt [redacted]`],
      );
      process.env.FORGE_ACCESS_TOKEN = secret;
      const pending = getPendingInteractions(sessionId);
      expect(pending.questions[0]!.question).not.toContain(secret);
      expect(pending.questions[0]!.options?.[0]).not.toContain(secret);
      expect(pending.questions[0]!.optionIds).toEqual(['oid-1']);
      expect(
        registry.answerQuestion(sessionId, 'q-env-pending', 'int-q-env-pending', 'label', 'oid-1', [
          secret,
        ]),
      ).toBe('resolved');
      await expect(promise).resolves.toBe(`opt ${secret}`);
    } finally {
      registry.finish(sessionId, 'completed');
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('keeps masking a pending question after its secret rotates away', async () => {
    const secret = 'rotatedquestionsec99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    const { collectConfiguredSecrets } = await import('@/lib/security/redact');
    process.env.FORGE_ACCESS_TOKEN = secret;
    collectConfiguredSecrets();
    const registry = getRunRegistry();
    registry.start(sessionId, 'r-question-rotated');
    try {
      const promise = registry.requestQuestion(
        sessionId,
        {
          callId: 'q-rotated',
          interactionId: 'int-q-rotated',
          toolCallInstanceId: 'inst-q-rotated',
          question: `which ${secret}?`,
          options: [`opt ${secret}`],
          optionIds: ['oid-9'],
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      delete process.env.FORGE_ACCESS_TOKEN;
      const pending = getPendingInteractions(sessionId);
      expect(pending.questions[0]!.question).not.toContain(secret);
      expect(pending.questions[0]!.options?.[0]).not.toContain(secret);
      expect(pending.questions[0]!.optionIds).toEqual(['oid-9']);
      expect(
        registry.answerQuestion(sessionId, 'q-rotated', 'int-q-rotated', 'label', 'oid-9', []),
      ).toBe('resolved');
      await expect(promise).resolves.toBe(`opt ${secret}`);
    } finally {
      registry.finish(sessionId, 'completed');
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});

describe('fatal error redaction', () => {
  it('redacts runner factory errors with forced current secrets', async () => {
    const secret = 'runnerfactorysecret99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const result = await startSessionRun({
        sessionId,
        prompt: 'boom please',
        emit,
        store,
        workspace,
        dataDir: path.join(workspace, '.data'),
        llmFactory: async () => {
          throw new Error(`factory exploded with ${secret}`);
        },
      });
      expect(result.status).toBe('error');
      expect(result.error).not.toContain(secret);
      expect(result.error).toContain('[redacted]');
      expect(JSON.stringify(events)).not.toContain(secret);
      const completed = events.find((event) => event.type === 'run_completed') as {
        error?: string;
      };
      expect(completed.error).not.toContain(secret);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('redacts loop errors in events, the result, and persisted meta.error', async () => {
    const secret = 'loopstreamsecretvalue99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    const exploding: LLMClient = {
      async *stream() {
        throw new Error(`stream died ${secret}`);
      },
    };
    try {
      const result = await startSessionRun({
        sessionId,
        prompt: 'stream please',
        emit,
        store,
        workspace,
        dataDir: path.join(workspace, '.data'),
        llmFactory: async () => exploding,
      });
      expect(result.status).toBe('error');
      expect(result.error).not.toContain(secret);
      expect(result.error).toContain('[redacted]');
      expect(JSON.stringify(events)).not.toContain(secret);
      const metaErrors = store
        .getSession(sessionId)!
        .messages.map((message) => message.meta.error)
        .filter((value) => value !== undefined);
      expect(metaErrors.length).toBeGreaterThan(0);
      for (const value of metaErrors) expect(value).not.toContain(secret);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('leaves benign error text byte-identical', async () => {
    const exploding: LLMClient = {
      async *stream() {
        throw new Error('plain benign failure 123');
      },
    };
    const result = await startSessionRun({
      sessionId,
      prompt: 'benign please',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () => exploding,
    });
    expect(result.error).toBe('plain benign failure 123');
  });
});

describe('plan mode session runner pins', () => {
  it('denies the subagent tool before execution and fires no hooks', async () => {
    const hookCalls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      hookCalls.push(String(input));
      return new Response('{}', { status: 200 });
    });
    fs.writeFileSync(
      path.join(workspace, 'forge.json'),
      JSON.stringify({
        hooks: {
          preToolUse: ['http://127.0.0.1:1/pre'],
          postToolUse: ['http://127.0.0.1:1/post'],
          runEnd: ['http://127.0.0.1:1/end'],
        },
      }),
      'utf8',
    );
    try {
      const result = await startSessionRun({
        sessionId,
        prompt: 'delegate in plan',
        permissionMode: 'plan',
        emit,
        store,
        workspace,
        dataDir: path.join(workspace, '.data'),
        llmFactory: async () =>
          new ScriptedLLM([
            {
              calls: [
                {
                  id: 'sub-plan',
                  name: 'subagent',
                  arguments: JSON.stringify({ description: 'look', prompt: 'inspect' }),
                },
              ],
            },
            { text: 'understood' },
          ]),
      });
      expect(result.status).toBe('completed');
      const tool = store
        .getSession(sessionId)!
        .messages.flatMap((message) => message.toolCalls)
        .find((call) => call.id === 'sub-plan');
      expect(tool?.status).toBe('denied');
      expect(hookCalls).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('emits no skipped-hooks warning for an empty plan-mode config', async () => {
    const result = await startSessionRun({
      sessionId,
      prompt: 'plain plan run',
      permissionMode: 'plan',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () => new ScriptedLLM([{ text: 'ok' }]),
    });
    expect(result.status).toBe('completed');
    const warnings = events.filter((event) => event.type === 'config_warning');
    expect(JSON.stringify(warnings)).not.toContain('skipped in plan mode');
  });

  it('redacts todo_update events and persisted todos while prompt todos stay raw', async () => {
    const secret = 'todosecretvalue9999';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    const requests: LLMRequest[] = [];
    const capturing: LLMClient = {
      async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
        requests.push(request);
        const responses = [
          {
            calls: [
              {
                id: 'todo-1',
                name: 'todo_write',
                arguments: JSON.stringify({
                  todos: [{ content: `handle ${secret}`, status: 'in_progress' }],
                }),
              },
            ],
          },
          { text: 'noted' },
        ];
        const response = responses[requests.length - 1] ?? { text: 'done' };
        if ('text' in response && response.text) yield { type: 'text', delta: response.text };
        for (const call of 'calls' in response ? (response.calls ?? []) : [])
          yield { type: 'tool_call', call };
        yield {
          type: 'usage',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    try {
      const result = await startSessionRun({
        sessionId,
        prompt: 'track the secret task',
        emit,
        store,
        workspace,
        dataDir: path.join(workspace, '.data'),
        llmFactory: async () => capturing,
      });
      expect(result.status).toBe('completed');
      const todoEvent = events.find((event) => event.type === 'todo_update');
      expect(JSON.stringify(todoEvent)).not.toContain(secret);
      expect(JSON.stringify(todoEvent)).toContain('[redacted]');
      const persisted = store.getSession(sessionId)!;
      expect(JSON.stringify(persisted.todos)).not.toContain(secret);
      // The in-run prompt list still carries the raw todo for the model.
      const secondRequest = requests[1]!;
      expect(JSON.stringify(secondRequest.messages)).toContain(secret);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});

describe('startSessionRun pre-loop abort terminal event', () => {
  it('emits exactly one aborted run_completed when aborted at claim time', async () => {
    const result = await startSessionRun({
      sessionId,
      prompt: 'go',
      emit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () => new ScriptedLLM([{ text: 'never' }]),
      onRunClaimed: (runId) => {
        abortSessionRun(sessionId, runId);
      },
    });
    expect(result.status).toBe('aborted');
    const completed = events.filter((event) => event.type === 'run_completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      status: 'aborted',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 0,
        durationMs: 0,
        costUsd: 0,
      },
    });
    expect(events.some((event) => event.type === 'run_started')).toBe(false);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(isSessionRunning(sessionId)).toBe(false);
  });

  it('still releases the claim when the aborted terminal emit throws', async () => {
    const throwingEmit = (event: AgentEvent): void => {
      if (event.type === 'run_completed') throw new Error('client gone');
      events.push(event);
    };
    const result = await startSessionRun({
      sessionId,
      prompt: 'go',
      emit: throwingEmit,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () => new ScriptedLLM([{ text: 'never' }]),
      onRunClaimed: (runId) => {
        abortSessionRun(sessionId, runId);
      },
    });
    expect(result.status).toBe('aborted');
    expect(isSessionRunning(sessionId)).toBe(false);
  });
});
