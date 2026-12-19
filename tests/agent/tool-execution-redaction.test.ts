import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeToolCall, type ToolExecutionContext } from '@/lib/agent/tool-execution';
import type { RunDeps } from '@/lib/agent/run-types';
import type { ToolDefinition } from '@/lib/tools/types';
import { getTool } from '@/lib/tools/registry';
import { createRunSecretGetter } from '@/lib/agent/run-secrets';
import { collectConfiguredSecrets } from '@/lib/security/redact';
import { HarnessStore } from '@/lib/db';
import type { AgentEvent } from '@/lib/agent/types';

interface PostPayload {
  args?: Record<string, unknown>;
  output?: string;
  status?: string;
}

const postPayloads = vi.hoisted(() => ({ current: [] as PostPayload[] }));

vi.mock('@/lib/agent/hooks', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    firePostToolUseHooks: async (
      _urls: readonly string[],
      payload: PostPayload & { status: string; output: string },
    ) => {
      postPayloads.current.push(payload);
    },
  };
});

const HEX64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

let workspace: string;
let savedToken: string | undefined;

beforeEach(() => {
  savedToken = process.env.FORGE_ACCESS_TOKEN;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tool-redact-'));
  postPayloads.current = [];
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
  if (savedToken === undefined) delete process.env.FORGE_ACCESS_TOKEN;
  else process.env.FORGE_ACCESS_TOKEN = savedToken;
});

function makeDeps(overrides: Partial<RunDeps> = {}): RunDeps {
  return {
    sessionId: 's1',
    prompt: 'go',
    llm: { stream: async function* () {} } as never,
    model: 'test-model',
    permissionMode: 'auto',
    workspace,
    dataDir: workspace,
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

function seededStore(): { store: HarnessStore; sessionId: string; messageId: string } {
  const store = new HarnessStore(':memory:');
  const session = store.createSession({ model: 'test-model' });
  const message = store.appendMessage(session.id, 'assistant', '');
  return { store, sessionId: session.id, messageId: message.id };
}

describe('ask_user event redaction', () => {
  it('redacts question, options, and answer while raw values reach deps.askUser', async () => {
    const secret = 'askexecsecretvalue99';
    const events: AgentEvent[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const tool = getTool('ask_user')!;
    const result = await executeToolCall(
      {
        id: 'ask-1',
        name: 'ask_user',
        arguments: JSON.stringify({
          question: `what about ${secret}?`,
          options: [`choose ${secret}`, 'plain'],
        }),
      },
      makeCtx(
        makeDeps({
          secrets: [secret],
          emit: (event) => events.push(event),
          askUser: async (question, options, _callId, optionIds, displayOptions) => {
            seen.push({ question, options, optionIds, displayOptions });
            return `the answer ${secret}`;
          },
        }),
        new Map([['ask_user', tool]]),
      ),
    );
    const questionEvent = events.find((event) => event.type === 'question') as {
      question: string;
      options?: string[];
      optionIds?: string[];
    };
    expect(questionEvent.question).not.toContain(secret);
    expect(questionEvent.options?.[0]).not.toContain(secret);
    expect(questionEvent.optionIds).toHaveLength(2);
    expect(seen[0]).toMatchObject({
      question: `what about ${secret}?`,
      options: [`choose ${secret}`, 'plain'],
      optionIds: questionEvent.optionIds,
    });
    expect(JSON.stringify(seen[0]!.displayOptions)).not.toContain(secret);
    const answered = events.find((event) => event.type === 'question_answered') as {
      answer: string;
    };
    expect(answered.answer).not.toContain(secret);
    expect(answered.answer).toContain('[redacted]');
    expect(result.history[0]!.content).not.toContain(secret);
  });

  it('emits an empty answer with dismissal wording in the tool output', async () => {
    const events: AgentEvent[] = [];
    const tool = getTool('ask_user')!;
    const result = await executeToolCall(
      { id: 'ask-2', name: 'ask_user', arguments: JSON.stringify({ question: 'anyone?' }) },
      makeCtx(
        makeDeps({ emit: (event) => events.push(event), askUser: async () => '' }),
        new Map([['ask_user', tool]]),
      ),
    );
    const answered = events.find((event) => event.type === 'question_answered') as {
      answer: string;
    };
    expect(answered.answer).toBe('');
    expect(result.history[0]!.content).toContain(
      'The user dismissed the question without answering.',
    );
  });

  it('emits an empty answer when ask_user errors', async () => {
    const secret = 'askerrorsecret99';
    const events: AgentEvent[] = [];
    const tool = getTool('ask_user')!;
    const result = await executeToolCall(
      { id: 'ask-3', name: 'ask_user', arguments: JSON.stringify({ question: 'anyone?' }) },
      makeCtx(
        makeDeps({
          emit: (event) => events.push(event),
          secrets: [secret],
          askUser: async () => {
            throw new Error(`boom ${secret}`);
          },
        }),
        new Map([['ask_user', tool]]),
      ),
    );
    const answered = events.find((event) => event.type === 'question_answered') as {
      answer: string;
    };
    expect(answered.answer).toBe('');
    expect(result.history[0]!.content).not.toContain(secret);
    expect(result.history[0]!.content).toContain('[redacted]');
  });

  it('masks through the production runner getter composition', async () => {
    const secret = 'wrappercompositionsecret1';
    process.env.FORGE_ACCESS_TOKEN = secret;
    collectConfiguredSecrets();
    delete process.env.FORGE_ACCESS_TOKEN;
    const store = new HarnessStore(':memory:');
    try {
      const events: AgentEvent[] = [];
      const tool = getTool('ask_user')!;
      await executeToolCall(
        {
          id: 'ask-3',
          name: 'ask_user',
          arguments: JSON.stringify({ question: `code ${secret}?`, options: [`pick ${secret}`] }),
        },
        makeCtx(
          makeDeps({
            secrets: createRunSecretGetter(store),
            emit: (event) => events.push(event),
            askUser: async () => 'ok',
          }),
          new Map([['ask_user', tool]]),
        ),
      );
      expect(JSON.stringify(events)).not.toContain(secret);
    } finally {
      store.close();
    }
  });

  it('degrades to shape-only redaction for an always-throwing injected getter', async () => {
    const events: AgentEvent[] = [];
    const tool = getTool('ask_user')!;
    const result = await executeToolCall(
      {
        id: 'ask-4',
        name: 'ask_user',
        arguments: JSON.stringify({ question: 'is password=hunter2secretvalue99 set?' }),
      },
      makeCtx(
        makeDeps({
          secrets: () => {
            throw new Error('getter down');
          },
          emit: (event) => events.push(event),
          askUser: async () => 'ok',
        }),
        new Map([['ask_user', tool]]),
      ),
    );
    expect(result.history[0]!.content).toContain('User answered: ok');
    const questionEvent = events.find((event) => event.type === 'question') as {
      question: string;
    };
    expect(questionEvent.question).not.toContain('hunter2secretvalue99');
    expect(questionEvent.question).toContain('[redacted]');
  });
});

describe('postToolUse hook output redaction', () => {
  const hooks = { preToolUse: [], postToolUse: ['http://hook.test/post'], runEnd: [] };

  it('redacts ordinary read_file hook output while history and rows keep the exemption', async () => {
    const secret = 'readhooksecretvalue99';
    fs.writeFileSync(path.join(workspace, 'notes.txt'), `hello ${secret} world`, 'utf8');
    const { store, sessionId, messageId } = seededStore();
    try {
      const tool = getTool('read_file')!;
      const result = await executeToolCall(
        { id: 'read-1', name: 'read_file', arguments: JSON.stringify({ path: 'notes.txt' }) },
        makeCtx(
          makeDeps({ sessionId, store, secrets: [secret], hooks }),
          new Map([['read_file', tool]]),
          { persist: true, messageId },
        ),
      );
      expect(postPayloads.current).toHaveLength(1);
      expect(postPayloads.current[0]!.output).not.toContain(secret);
      expect(postPayloads.current[0]!.output).toContain('[redacted]');
      expect(result.history[0]!.content).toContain(secret);
      const persisted = store
        .getSession(sessionId)!
        .messages.flatMap((entry) => entry.toolCalls)
        .find((entry) => entry.id === 'read-1')!;
      expect(persisted.result).toContain(secret);
    } finally {
      store.close();
    }
  });

  it('redacts non-exempt output in history as well as the hook payload', async () => {
    const secret = 'nonexemptsecretvalue99';
    const tool: ToolDefinition = {
      name: 'bash',
      label: 'Bash',
      description: 'stub',
      risk: 'execute',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ output: `ran ${secret}` }),
    };
    const result = await executeToolCall(
      { id: 'bash-1', name: 'bash', arguments: JSON.stringify({ command: 'echo hi' }) },
      makeCtx(makeDeps({ secrets: [secret], hooks }), new Map([['bash', tool]])),
    );
    expect(postPayloads.current[0]!.output).not.toContain(secret);
    expect(result.history[0]!.content).not.toContain(secret);
  });

  it('masks raw credential content identified only by an argument path', async () => {
    // MCP-shaped return: raw content lines and no data object, so only the
    // argument path identifies the credential file.
    const tool: ToolDefinition = {
      name: 'custom_reader',
      label: 'Custom reader',
      description: 'stub',
      risk: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ output: 'GENERIC_SETTING=opaquevalue123\n' }),
    };
    const result = await executeToolCall(
      { id: 'custom-1', name: 'custom_reader', arguments: JSON.stringify({ path: '.env' }) },
      makeCtx(makeDeps({ secrets: [], hooks }), new Map([['custom_reader', tool]])),
    );
    expect(result.history[0]!.content).not.toContain('opaquevalue123');
    expect(result.history[0]!.content).toContain('[redacted]');
    expect(postPayloads.current[0]!.output).not.toContain('opaquevalue123');
    expect(postPayloads.current[0]!.output).toContain('[redacted]');
  });

  // The real read tool caps its own output below the 60k truncation, so the
  // boundary fixtures use a stub named read_file: exemption is keyed by name.
  it('leaves no fragment when a secret straddles the truncate head boundary', async () => {
    const secret = 'boundarysecret99xx';
    const bigOutput = `${'A'.repeat(41_990)}${secret}${'B'.repeat(30_000)}`;
    const tool: ToolDefinition = {
      name: 'read_file',
      label: 'Read',
      description: 'stub',
      risk: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ output: bigOutput, data: { path: 'notes.txt' } }),
    };
    await executeToolCall(
      { id: 'read-big', name: 'read_file', arguments: JSON.stringify({ path: 'notes.txt' }) },
      makeCtx(makeDeps({ secrets: [secret], hooks }), new Map([['read_file', tool]])),
    );
    const payloadOutput = postPayloads.current[0]!.output ?? '';
    expect(payloadOutput).not.toContain(secret);
    expect(payloadOutput).not.toContain('boundarysecret');
    expect(payloadOutput).toContain('[redacted]');
  });

  it('leaves no fragment when a secret straddles the truncate tail boundary', async () => {
    const secret = 'tailboundarysecret99';
    const total = 72_007;
    const start = total - 18_000 - 10;
    const bigOutput = `${'A'.repeat(start)}${secret}` + 'B'.repeat(total - start - secret.length);
    const tool: ToolDefinition = {
      name: 'read_file',
      label: 'Read',
      description: 'stub',
      risk: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ output: bigOutput, data: { path: 'notes.txt' } }),
    };
    await executeToolCall(
      { id: 'read-tail', name: 'read_file', arguments: JSON.stringify({ path: 'notes.txt' }) },
      makeCtx(makeDeps({ secrets: [secret], hooks }), new Map([['read_file', tool]])),
    );
    const payloadOutput = postPayloads.current[0]!.output ?? '';
    expect(payloadOutput).not.toContain(secret);
    expect(payloadOutput).not.toContain('boundarysecret');
    expect(payloadOutput).not.toContain('ecret99');
  });
});

describe('credential-path argument copies', () => {
  it('masks .env argument contents at every outward copy while the tool writes real content', async () => {
    const content = `MY_SETTING=opaque-value-123\nENCRYPTION_KEY=${HEX64}`;
    const { store, sessionId, messageId } = seededStore();
    const events: AgentEvent[] = [];
    const hookBodies: string[] = [];
    try {
      const tool = getTool('write_file')!;
      const deps = makeDeps({
        sessionId,
        store,
        secrets: [],
        emit: (event) => events.push(event),
        hooks: {
          preToolUse: ['http://hook.test/pre'],
          postToolUse: ['http://hook.test/post'],
          runEnd: [],
        },
        hookFetch: async (_url, init) => {
          hookBodies.push(String(init?.body ?? ''));
          return new Response(JSON.stringify({ decision: 'allow' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      const ctx = makeCtx(deps, new Map([['write_file', tool]]), { persist: true, messageId });
      await executeToolCall(
        {
          id: 'write-env',
          name: 'write_file',
          arguments: JSON.stringify({ path: '.env', content }),
        },
        ctx,
      );
      const persisted = store
        .getSession(sessionId)!
        .messages.flatMap((entry) => entry.toolCalls)
        .find((entry) => entry.id === 'write-env')!;
      const outward = [
        JSON.stringify(events),
        JSON.stringify(persisted.args),
        hookBodies.join('\n'),
        JSON.stringify(postPayloads.current.map((payload) => payload.args ?? {})),
      ].join('\n');
      expect(outward).not.toContain('opaque-value-123');
      expect(outward).not.toContain(HEX64);
      expect(outward).toContain('[redacted]');
      // The executed tool still received the original content.
      expect(fs.readFileSync(path.join(workspace, '.env'), 'utf8')).toBe(content);

      // The file_path alias form masks through the same derivation.
      postPayloads.current = [];
      events.length = 0;
      await executeToolCall(
        {
          id: 'write-alias',
          name: 'write_file',
          arguments: JSON.stringify({ file_path: '.env.local', content }),
        },
        ctx,
      );
      expect(JSON.stringify(events)).not.toContain('opaque-value-123');
      expect(JSON.stringify(postPayloads.current)).not.toContain(HEX64);
      expect(fs.readFileSync(path.join(workspace, '.env.local'), 'utf8')).toBe(content);

      // A non-credential path leaves generic assignments in argument copies.
      events.length = 0;
      await executeToolCall(
        {
          id: 'write-notes',
          name: 'write_file',
          arguments: JSON.stringify({ path: 'notes.txt', content }),
        },
        ctx,
      );
      expect(JSON.stringify(events)).toContain('MY_SETTING=opaque-value-123');
    } finally {
      store.close();
    }
  });

  it('masks read output identified only by data.file_path', async () => {
    const secret = 'datafilepathsecret9';
    const tool: ToolDefinition = {
      name: 'read_file',
      label: 'Read',
      description: 'stub',
      risk: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({
        output: `content ${secret}\nGENERIC_SETTING=opaque-value-123`,
        data: { file_path: '.env', content: 'GENERIC_SETTING=opaque-value-123' },
      }),
    };
    const result = await executeToolCall(
      { id: 'read-alias', name: 'read_file', arguments: JSON.stringify({}) },
      makeCtx(
        makeDeps({
          secrets: [secret],
          hooks: { preToolUse: [], postToolUse: ['http://hook.test/post'], runEnd: [] },
        }),
        new Map([['read_file', tool]]),
      ),
    );
    expect(result.history[0]!.content).not.toContain(secret);
    expect(result.history[0]!.content).not.toContain('opaque-value-123');
    expect(postPayloads.current[0]!.output).not.toContain('opaque-value-123');
  });
});
