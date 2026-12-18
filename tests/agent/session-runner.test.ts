import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    registry.resolveApproval('c1', 'allow');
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
    registry.resolveApproval('sub-1', 'allow');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const nested = getPendingInteractions(sessionId).approvals;
    expect(nested).toHaveLength(1);
    expect(nested[0]!.callId).toBe('nested-write');
    expect(events.filter((event) => event.type === 'approval_required')).toHaveLength(2);
    registry.resolveApproval('nested-write', 'allow');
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
    registry.answerQuestion('ask-1', 'yes');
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
      expect(registry.resolveApproval('c-env-pending', 'allow')).toBe(true);
      await expect(promise).resolves.toEqual({ decision: 'allow' });
    } finally {
      registry.finish(sessionId, 'completed');
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});
