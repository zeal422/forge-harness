import { describe, expect, it, vi } from 'vitest';
import { executeToolCall, type ToolExecutionContext } from '@/lib/agent/tool-execution';
import type { RunDeps } from '@/lib/agent/run-types';
import type { ToolDefinition } from '@/lib/tools/types';
import { getTool } from '@/lib/tools/registry';
import { createSubagentRunner } from '@/lib/agent/subagent';
import { HarnessStore } from '@/lib/db';
import type { AgentEvent } from '@/lib/agent/types';

const writeTool: ToolDefinition = {
  name: 'write_file',
  label: 'Write file',
  description: 'Writes a file',
  risk: 'write',
  parameters: { type: 'object', properties: {} },
  execute: async () => ({ output: 'done' }),
};

function makeDeps(overrides: Partial<RunDeps> = {}): RunDeps {
  return {
    sessionId: 's1',
    prompt: 'go',
    llm: { stream: async function* () {} } as never,
    model: 'test-model',
    permissionMode: 'auto',
    workspace: '/tmp',
    dataDir: '/tmp',
    signal: new AbortController().signal,
    emit: () => undefined,
    requestApproval: async () => ({ decision: 'allow' }),
    askUser: async () => '',
    ...overrides,
  };
}

function makeCtx(
  deps: RunDeps,
  toolMap: Map<string, ToolDefinition>,
  overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return {
    deps,
    runId: 'run-1',
    messageId: 'm1',
    toolMap,
    allowedTools: new Set(),
    persist: false,
    todos: [],
    setTodos: () => undefined,
    captureSnapshot: () => undefined,
    ...overrides,
  };
}

describe('subagent tool without custom agents', () => {
  it('names no available agents when none are defined', async () => {
    const tool = getTool('subagent')!;
    const result = await executeToolCall(
      {
        id: 'c9',
        name: 'subagent',
        arguments: JSON.stringify({ agent: 'nope', description: 'd', prompt: 'p' }),
      },
      makeCtx(makeDeps({ runSubagent: async () => 'unused' }), new Map([['subagent', tool]])),
    );
    expect(result.history[0]!.content).toContain('none defined');
  });

  it('tolerates a missing agents list in the subagent runner', async () => {
    const runner = createSubagentRunner(makeDeps() as never);
    const output = await runner({ description: 'd', prompt: 'p', agent: 'nope' });
    expect(output).toContain('Unknown agent "nope"');
    expect(output).toContain('none defined');
  });
});

describe('tool argument redaction', () => {
  it('redacts args in persisted rows, events and hook payloads but executes originals', async () => {
    const secret = 'hunter2secretvalue99';
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({ model: 'test-model' });
      const message = store.appendMessage(session.id, 'assistant', '');
      const events: AgentEvent[] = [];
      const hookBodies: string[] = [];
      let executedContent: unknown;
      const spyingTool: ToolDefinition = {
        ...writeTool,
        execute: async (args) => {
          executedContent = args.content;
          return { output: 'done' };
        },
      };
      const result = await executeToolCall(
        {
          id: 'c-secret',
          name: 'write_file',
          arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
        },
        makeCtx(
          makeDeps({
            sessionId: session.id,
            store,
            secrets: [secret],
            emit: (event) => events.push(event),
            hooks: { preToolUse: ['http://hook.test/pre'], postToolUse: [], runEnd: [] },
            hookFetch: async (_url, init) => {
              hookBodies.push(String(init?.body ?? ''));
              return new Response(JSON.stringify({ decision: 'allow' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          }),
          new Map([['write_file', spyingTool]]),
          { persist: true, messageId: message.id },
        ),
      );
      expect(result.history[0]!.content).toBe('done');
      expect(executedContent).toBe(`token ${secret}`);
      const persisted = store
        .getSession(session.id)!
        .messages.flatMap((entry) => entry.toolCalls)
        .find((entry) => entry.id === 'c-secret')!;
      expect(JSON.stringify(persisted.args)).not.toContain(secret);
      expect(JSON.stringify(persisted.args)).toContain('[redacted]');
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(hookBodies.join('\n')).not.toContain(secret);
    } finally {
      store.close();
    }
  });

  it('redacts args in approval payloads but carries originals for rule proposal', async () => {
    const secret = 'hunter2secretvalue99';
    let payloadArgs: Record<string, unknown> | undefined;
    let ruleArgs: Record<string, unknown> | undefined;
    const events: AgentEvent[] = [];
    const result = await executeToolCall(
      {
        id: 'c-approval',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: secret }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: [secret],
          emit: (event) => events.push(event),
          requestApproval: async (request) => {
            payloadArgs = request.args;
            ruleArgs = request.ruleArgs;
            return { decision: 'allow' };
          },
        }),
        new Map([['write_file', writeTool]]),
      ),
    );
    expect(result.history[0]!.content).toBe('done');
    expect(JSON.stringify(payloadArgs)).not.toContain(secret);
    expect(JSON.stringify(payloadArgs)).toContain('[redacted]');
    expect(ruleArgs).toEqual({ path: 'x.txt', content: secret });
    expect(JSON.stringify(events)).not.toContain(secret);
    const approvalEvent = events.find((event) => event.type === 'approval_required') as
      Record<string, unknown> | undefined;
    expect(approvalEvent).toBeDefined();
    expect(approvalEvent).not.toHaveProperty('ruleArgs');
  });
});

describe('secret refresh across waits', () => {
  it('uses secrets added during approval for hooks, execution context and results', async () => {
    const secret = 'midrunsecretvalue99';
    let current: string[] = [];
    const hookBodies: string[] = [];
    let executedContent: unknown;
    let contextSecrets: ReadonlyArray<string> | undefined;
    const tool: ToolDefinition = {
      ...writeTool,
      execute: async (args, tctx) => {
        executedContent = args.content;
        contextSecrets = typeof tctx.secrets === 'function' ? tctx.secrets() : tctx.secrets;
        return { output: `ran token ${secret}` };
      },
    };
    const result = await executeToolCall(
      {
        id: 'c-refresh',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: () => current,
          requestApproval: async () => {
            current = [secret];
            return { decision: 'allow' };
          },
          hooks: { preToolUse: ['http://hook.test/pre'], postToolUse: [], runEnd: [] },
          hookFetch: async (_url, init) => {
            hookBodies.push(String(init?.body ?? ''));
            return new Response(JSON.stringify({ decision: 'allow' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        }),
        new Map([['write_file', tool]]),
      ),
    );
    expect(executedContent).toBe(`token ${secret}`);
    expect(contextSecrets).toEqual([secret]);
    expect(hookBodies.join('\n')).not.toContain(secret);
    expect(result.history[0]!.content).not.toContain(secret);
    expect(result.history[0]!.content).toContain('[redacted]');
  });

  it('forces the initial lookup so the tool_call event masks newly added credentials', async () => {
    const secret = 'initialsecretvalue77';
    const store = [] as string[];
    let cached: string[] = [];
    const ttlGetter = (force = false): ReadonlyArray<string> => {
      if (force) cached = [...store];
      return cached;
    };
    ttlGetter(); // prime the cache before the credential exists
    store.push(secret);
    const events: AgentEvent[] = [];
    let executedContent: unknown;
    const tool: ToolDefinition = {
      ...writeTool,
      execute: async (args) => {
        executedContent = args.content;
        return { output: 'done' };
      },
    };
    await executeToolCall(
      {
        id: 'c-initial-ttl',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
      },
      makeCtx(
        makeDeps({ secrets: ttlGetter, emit: (event) => events.push(event) }),
        new Map([['write_file', tool]]),
      ),
    );
    expect(executedContent).toBe(`token ${secret}`);
    const toolCallEvent = events.find((event) => event.type === 'tool_call');
    expect(JSON.stringify(toolCallEvent)).not.toContain(secret);
    expect(JSON.stringify(toolCallEvent)).toContain('[redacted]');
  });

  it('redacts web_search results with secrets resolved after the network wait', async () => {
    const secret = 'websecretvalue12345';
    const previousKey = process.env.ZAI_API_KEY;
    process.env.ZAI_API_KEY = 'test-key-value-123456';
    let live = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        live = true;
        return {
          ok: true,
          json: async () => ({
            search_result: [{ title: 't', link: 'https://example.com', content: `leak ${secret}` }],
          }),
        } as never;
      }),
    );
    try {
      const events: AgentEvent[] = [];
      const result = await executeToolCall(
        { id: 'c-web', name: 'web_search', arguments: JSON.stringify({ query: 'q' }) },
        makeCtx(
          makeDeps({
            secrets: () => (live ? [secret] : []),
            emit: (event) => events.push(event),
          }),
          new Map([['web_search', getTool('web_search')!]]),
        ),
      );
      expect(result.history[0]!.content).not.toContain(secret);
      expect(result.history[0]!.content).toContain('[redacted]');
      expect(JSON.stringify(events)).not.toContain(secret);
    } finally {
      vi.unstubAllGlobals();
      if (previousKey === undefined) delete process.env.ZAI_API_KEY;
      else process.env.ZAI_API_KEY = previousKey;
    }
  });

  it('forces a refresh after approval waits instead of serving the TTL cache', async () => {
    const secret = 'ttlsecretvalue1234';
    const store = ['initialsecret123'];
    let cached: string[] = [...store];
    // Mimics the runner getter: zero-argument reads serve the 30s cache,
    // only a forced read re-collects.
    const ttlGetter = (force = false): ReadonlyArray<string> => {
      if (force) cached = [...store];
      return cached;
    };
    const tool: ToolDefinition = {
      ...writeTool,
      execute: async () => ({ output: `ran ${secret} and initialsecret123` }),
    };
    const result = await executeToolCall(
      {
        id: 'c-ttl',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: ttlGetter,
          requestApproval: async () => {
            store.push(secret);
            return { decision: 'allow' };
          },
        }),
        new Map([['write_file', tool]]),
      ),
    );
    expect(result.history[0]!.content).not.toContain(secret);
    expect(result.history[0]!.content).not.toContain('initialsecret123');
    expect(result.history[0]!.content).toContain('[redacted]');
  });

  it('keeps masking a credential rotated away during the approval wait', async () => {
    const oldSecret = 'rotatedoutsecret1';
    const newSecret = 'rotatedinsecret22';
    let current: string[] = [oldSecret];
    const tool: ToolDefinition = {
      ...writeTool,
      execute: async () => ({ output: `used ${oldSecret} then ${newSecret}` }),
    };
    const result = await executeToolCall(
      {
        id: 'c-rotate',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: `token ${oldSecret}` }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: () => current,
          requestApproval: async () => {
            current = [newSecret];
            return { decision: 'allow' };
          },
        }),
        new Map([['write_file', tool]]),
      ),
    );
    expect(result.history[0]!.content).not.toContain(oldSecret);
    expect(result.history[0]!.content).not.toContain(newSecret);
    expect(JSON.stringify(result.history)).toContain('[redacted]');
  });

  it('rewrites persisted args and allow notes with secrets added during approval', async () => {
    const secret = 'latesecretvalue123';
    let current: string[] = [];
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({ model: 'test-model' });
      const message = store.appendMessage(session.id, 'assistant', '');
      let executedContent: unknown;
      const tool: ToolDefinition = {
        ...writeTool,
        execute: async (args) => {
          executedContent = args.content;
          return { output: 'done' };
        },
      };
      const result = await executeToolCall(
        {
          id: 'c-late',
          name: 'write_file',
          arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
        },
        makeCtx(
          makeDeps({
            sessionId: session.id,
            store,
            permissionMode: 'default',
            secrets: () => current,
            requestApproval: async () => {
              current = [secret];
              return { decision: 'allow', comment: `note ${secret}` };
            },
          }),
          new Map([['write_file', tool]]),
          { persist: true, messageId: message.id },
        ),
      );
      expect(executedContent).toBe(`token ${secret}`);
      const persisted = store
        .getSession(session.id)!
        .messages.flatMap((entry) => entry.toolCalls)
        .find((entry) => entry.id === 'c-late')!;
      expect(JSON.stringify(persisted.args)).not.toContain(secret);
      expect(JSON.stringify(persisted.args)).toContain('[redacted]');
      const note = result.history.find((entry) => entry.role === 'user');
      expect(note?.content).toContain('[Note attached to your approval of write_file]');
      expect(note?.content).not.toContain(secret);
    } finally {
      store.close();
    }
  });

  it('redacts the allow note with secrets added during the pre-hook wait', async () => {
    const secret = 'hookaddedsecret123';
    let current: string[] = [];
    const result = await executeToolCall(
      {
        id: 'c-note-hook',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: () => current,
          requestApproval: async () => ({ decision: 'allow', comment: `note ${secret}` }),
          hooks: { preToolUse: ['http://hook.test/pre'], postToolUse: [], runEnd: [] },
          hookFetch: async () => {
            current = [secret];
            return new Response(JSON.stringify({ decision: 'allow' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        }),
        new Map([['write_file', writeTool]]),
      ),
    );
    const note = result.history.find((entry) => entry.role === 'user');
    expect(note?.content).toContain('[Note attached to your approval of write_file]');
    expect(note?.content).not.toContain(secret);
    expect(note?.content).toContain('[redacted]');
  });

  it('does not retain plaintext args when approval denies after a mid-wait credential', async () => {
    const secret = 'approvaldenysecret1';
    let current: string[] = [];
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({ model: 'test-model' });
      const message = store.appendMessage(session.id, 'assistant', '');
      await executeToolCall(
        {
          id: 'c-deny-approval',
          name: 'write_file',
          arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
        },
        makeCtx(
          makeDeps({
            sessionId: session.id,
            store,
            permissionMode: 'default',
            secrets: () => current,
            requestApproval: async () => {
              current = [secret];
              return { decision: 'deny' };
            },
          }),
          new Map([['write_file', writeTool]]),
          { persist: true, messageId: message.id },
        ),
      );
      const persisted = store
        .getSession(session.id)!
        .messages.flatMap((entry) => entry.toolCalls)
        .find((entry) => entry.id === 'c-deny-approval')!;
      expect(persisted.status).toBe('denied');
      expect(JSON.stringify(persisted.args)).not.toContain(secret);
      expect(JSON.stringify(persisted.args)).toContain('[redacted]');
    } finally {
      store.close();
    }
  });

  it('does not retain plaintext args when a pre-tool hook denies after a mid-wait credential', async () => {
    const secret = 'hookdenysecretvalue1';
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({ model: 'test-model' });
      const message = store.appendMessage(session.id, 'assistant', '');
      let current: string[] = [];
      await executeToolCall(
        {
          id: 'c-deny-hook',
          name: 'write_file',
          arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
        },
        makeCtx(
          makeDeps({
            sessionId: session.id,
            store,
            permissionMode: 'auto',
            secrets: () => current,
            hooks: { preToolUse: ['http://hook.test/pre'], postToolUse: [], runEnd: [] },
            hookFetch: async () => {
              current = [secret];
              return new Response(JSON.stringify({ decision: 'deny', reason: 'nope' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          }),
          new Map([['write_file', writeTool]]),
          { persist: true, messageId: message.id },
        ),
      );
      const persisted = store
        .getSession(session.id)!
        .messages.flatMap((entry) => entry.toolCalls)
        .find((entry) => entry.id === 'c-deny-hook')!;
      expect(persisted.status).toBe('denied');
      expect(JSON.stringify(persisted.args)).not.toContain(secret);
      expect(JSON.stringify(persisted.args)).toContain('[redacted]');
    } finally {
      store.close();
    }
  });

  it('keeps the allow note in history when a pre-tool hook blocks the call', async () => {
    const result = await executeToolCall(
      {
        id: 'c-note-blocked',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          requestApproval: async () => ({ decision: 'allow', comment: 'note for the record' }),
          hooks: { preToolUse: ['http://hook.test/pre'], postToolUse: [], runEnd: [] },
          hookFetch: async () =>
            new Response(JSON.stringify({ decision: 'deny', reason: 'hook says no' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        }),
        new Map([['write_file', writeTool]]),
      ),
    );
    const note = result.history.find((entry) => entry.role === 'user');
    expect(note?.content).toContain('[Note attached to your approval of write_file]');
    expect(note?.content).toContain('note for the record');
    expect(result.history.at(-1)?.content).toContain('Permission denied: hook says no');
  });

  it('re-redacts the allow note with secrets added during execution', async () => {
    const secret = 'execaddedsecret123';
    let current: string[] = [];
    const tool: ToolDefinition = {
      ...writeTool,
      execute: async () => {
        current = [secret];
        return { output: 'done' };
      },
    };
    const result = await executeToolCall(
      {
        id: 'c-note-exec',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: () => current,
          requestApproval: async () => ({ decision: 'allow', comment: `note ${secret}` }),
        }),
        new Map([['write_file', tool]]),
      ),
    );
    const note = result.history.find((entry) => entry.role === 'user');
    expect(note?.content).toContain('[Note attached to your approval of write_file]');
    expect(note?.content).not.toContain(secret);
    expect(note?.content).toContain('[redacted]');
  });

  it('updates the pending approval args object in place after refresh', async () => {
    const secret = 'latesecretpending123';
    let current: string[] = [];
    let pendingArgs: Record<string, unknown> | undefined;
    const result = await executeToolCall(
      {
        id: 'c-pending',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: () => current,
          requestApproval: async (request) => {
            pendingArgs = request.args;
            current = [secret];
            return { decision: 'allow' };
          },
        }),
        new Map([['write_file', writeTool]]),
      ),
    );
    expect(result.history[0]!.content).toBe('done');
    expect(JSON.stringify(pendingArgs)).not.toContain(secret);
  });

  it('uses secrets added during approval for denial comments', async () => {
    const secret = 'midrunsecretvalue99';
    let current: string[] = [];
    const result = await executeToolCall(
      {
        id: 'c-deny-refresh',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
      },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          secrets: () => current,
          requestApproval: async () => {
            current = [secret];
            return { decision: 'deny', comment: `never use ${secret}` };
          },
        }),
        new Map([['write_file', writeTool]]),
      ),
    );
    expect(result.history[0]!.content).toContain('Permission denied by the user');
    expect(result.history[0]!.content).not.toContain(secret);
    expect(result.history[0]!.content).toContain('[redacted]');
  });
});

describe('secret rotation during a call', () => {
  it('keeps call-start secrets in the union after they rotate away', async () => {
    const secret = 'rotatedsecretvalue99';
    let current: string[] = [secret];
    const tool: ToolDefinition = {
      ...writeTool,
      execute: async () => {
        current = [];
        return { output: `ran token ${secret}` };
      },
    };
    const result = await executeToolCall(
      {
        id: 'c-rotate',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
      },
      makeCtx(makeDeps({ secrets: () => current }), new Map([['write_file', tool]])),
    );
    expect(result.history[0]!.content).not.toContain(secret);
    expect(result.history[0]!.content).toContain('[redacted]');
  });

  it('rebuilds post-hook arguments with secrets added during execution', async () => {
    const secret = 'midrunsecretvalue99';
    let current: string[] = [];
    const hookBodies: string[] = [];
    const tool: ToolDefinition = {
      ...writeTool,
      execute: async () => {
        current = [secret];
        return { output: 'done' };
      },
    };
    await executeToolCall(
      {
        id: 'c-posthook',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: `token ${secret}` }),
      },
      makeCtx(
        makeDeps({
          secrets: () => current,
          hooks: { preToolUse: [], postToolUse: ['http://hook.test/post'], runEnd: [] },
          hookFetch: async (_url, init) => {
            hookBodies.push(String(init?.body ?? ''));
            return new Response('ok', { status: 200 });
          },
        }),
        new Map([['write_file', tool]]),
      ),
    );
    expect(hookBodies).toHaveLength(1);
    expect(hookBodies[0]).not.toContain(secret);
    expect(hookBodies[0]).toContain('[redacted]');
  });
});

describe('malformed secrets getter', () => {
  it('does not crash when the getter throws', async () => {
    const result = await executeToolCall(
      {
        id: 'c-throwing',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
      },
      makeCtx(
        makeDeps({
          secrets: (() => {
            throw new Error('getter boom');
          }) as never,
        }),
        new Map([['write_file', writeTool]]),
      ),
    );
    expect(result.history[0]!.content).toBe('done');
  });

  it('does not crash when the getter returns undefined', async () => {
    const result = await executeToolCall(
      {
        id: 'c-malformed',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
      },
      makeCtx(
        makeDeps({ secrets: (() => undefined) as never }),
        new Map([['write_file', writeTool]]),
      ),
    );
    expect(result.history[0]!.content).toBe('done');
  });
});

describe('executeToolCall without persistence', () => {
  it('reports an unknown tool without touching the store', async () => {
    const result = await executeToolCall(
      { id: 'c1', name: 'nope', arguments: '{}' },
      makeCtx(makeDeps(), new Map()),
    );
    expect(result.counted).toBe(false);
    expect(result.history[0]!.content).toContain('unknown tool "nope"');
  });

  it('denies writes in plan mode without touching the store', async () => {
    const executeSpy = vi.fn(async () => ({ output: 'done' }));
    const result = await executeToolCall(
      { id: 'c2', name: 'write_file', arguments: '{"path":"x.txt","content":"y"}' },
      makeCtx(
        makeDeps({ permissionMode: 'plan' }),
        new Map([['write_file', { ...writeTool, execute: executeSpy }]]),
      ),
    );
    expect(executeSpy).not.toHaveBeenCalled();
    expect(result.history[0]!.content).toContain('Permission denied:');
  });

  it('reports an approval denial without touching the store', async () => {
    const executeSpy = vi.fn(async () => ({ output: 'done' }));
    const result = await executeToolCall(
      { id: 'c3', name: 'write_file', arguments: '{"path":"x.txt","content":"y"}' },
      makeCtx(
        makeDeps({
          permissionMode: 'default',
          requestApproval: async () => ({ decision: 'deny' }),
        }),
        new Map([['write_file', { ...writeTool, execute: executeSpy }]]),
      ),
    );
    expect(executeSpy).not.toHaveBeenCalled();
    expect(result.history[0]!.content).toContain('Permission denied by the user');
  });

  it('reports a hook denial without touching the store', async () => {
    const executeSpy = vi.fn(async () => ({ output: 'done' }));
    const result = await executeToolCall(
      { id: 'c4', name: 'write_file', arguments: '{"path":"x.txt","content":"y"}' },
      makeCtx(
        makeDeps({
          hooks: { preToolUse: ['http://hook.test/pre'], postToolUse: [], runEnd: [] },
          hookFetch: async () =>
            new Response(JSON.stringify({ decision: 'deny', reason: 'hook says no' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        }),
        new Map([['write_file', { ...writeTool, execute: executeSpy }]]),
      ),
    );
    expect(executeSpy).not.toHaveBeenCalled();
    expect(result.history[0]!.content).toBe('Permission denied: hook says no');
  });
});
