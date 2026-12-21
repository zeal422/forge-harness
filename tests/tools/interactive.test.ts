import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { todoTool, askUserTool, subagentTool } from '@/lib/tools/interactive';
import { ToolInputError } from '@/lib/tools/types';
import { formatJson, assertUnaborted, text } from '@/lib/tools/types';
import { getTool, getToolsForRun, toProviderTools, toolIndexForPrompt } from '@/lib/tools/registry';
import { makeToolContext } from '../helpers/tool-ctx';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-interactive-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('todo_write', () => {
  it('replaces the todo list and emits an update', async () => {
    const { ctx, todos, events } = makeToolContext({ workspace });
    const result = await todoTool.execute(
      {
        todos: [
          { content: 'explore', status: 'completed' },
          { content: 'implement', status: 'in_progress', priority: 'high' },
          { content: 'verify', status: 'pending' },
        ],
      },
      ctx,
    );
    expect(todos).toHaveLength(3);
    expect(todos[1]).toMatchObject({
      content: 'implement',
      status: 'in_progress',
      priority: 'high',
    });
    expect(result.output).toContain('[x] explore');
    expect(result.output).toContain('[>] implement');
    expect(result.output).toContain('[ ] verify');
    expect(events.some((event) => event.type === 'todo_update')).toBe(true);
    const data = result.data as { todos: Array<{ id: string }> };
    expect(data.todos.every((todo) => todo.id.startsWith('todo-'))).toBe(true);
  });

  it('keeps provided ids', async () => {
    const { ctx } = makeToolContext({ workspace });
    const result = await todoTool.execute(
      { todos: [{ id: 'fixed', content: 'one', status: 'pending' }] },
      ctx,
    );
    expect((result.data as { todos: Array<{ id: string }> }).todos[0]!.id).toBe('fixed');
  });

  it('rejects malformed todo payloads', async () => {
    const { ctx } = makeToolContext({ workspace });
    await expect(todoTool.execute({ todos: [] }, ctx)).resolves.toBeDefined();
    await expect(
      todoTool.execute({ todos: [{ content: '', status: 'pending' }] }, ctx),
    ).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      todoTool.execute({ todos: [{ content: 'x', status: 'nope' }] }, ctx),
    ).rejects.toThrow(ToolInputError);
    await expect(todoTool.execute({}, ctx)).rejects.toThrow(ToolInputError);
  });
});

describe('ask_user', () => {
  it('returns the user answer and emits a question event', async () => {
    const { ctx, events } = makeToolContext({ workspace, askAnswer: '  red  ' });
    const result = await askUserTool.execute(
      { question: 'Pick a colour', options: ['red', 'blue'] },
      ctx,
    );
    expect(result.output).toBe('User answered: red');
    expect(result.data).toMatchObject({ question: 'Pick a colour', answer: '  red  ' });
    const question = events.find((event) => event.type === 'question');
    expect(question).toMatchObject({ callId: 'call-1', options: ['red', 'blue'] });
  });

  it('redacts the question event while ctx.askUser receives raw inputs and stable ids', async () => {
    const secret = 'asksecretvalue99';
    const { ctx, events, askCalls } = makeToolContext({
      workspace,
      askAnswer: 'picked',
      secrets: [secret],
    });
    const rawOptions = [`choose ${secret}`, 'plain'];
    await askUserTool.execute({ question: `does ${secret} apply?`, options: rawOptions }, ctx);
    const question = events.find((event) => event.type === 'question') as {
      question: string;
      options?: string[];
      optionIds?: string[];
    };
    expect(question.question).not.toContain(secret);
    expect(question.question).toContain('[redacted]');
    expect(question.options?.[0]).not.toContain(secret);
    expect(question.options?.[1]).toBe('plain');
    expect(question.optionIds).toHaveLength(2);
    expect(new Set(question.optionIds).size).toBe(2);
    expect(askCalls).toHaveLength(1);
    expect(askCalls[0]).toMatchObject({
      question: `does ${secret} apply?`,
      options: rawOptions,
      optionIds: question.optionIds,
    });
    expect(askCalls[0]!.displayOptions?.[0]).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it('omits optionIds when options are omitted', async () => {
    const { ctx, events } = makeToolContext({ workspace, askAnswer: 'free' });
    await askUserTool.execute({ question: 'open ended?' }, ctx);
    const question = events.find((event) => event.type === 'question') as Record<string, unknown>;
    expect(question.options).toBeUndefined();
    expect(question).not.toHaveProperty('optionIds');
  });

  it('keeps masking through the collector fallback when the getter throws', async () => {
    const secret = 'throwinggettersecret7';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    const { collectConfiguredSecrets } = await import('@/lib/security/redact');
    collectConfiguredSecrets();
    delete process.env.FORGE_ACCESS_TOKEN;
    try {
      const { ctx, events } = makeToolContext({
        workspace,
        askAnswer: 'ok',
        secrets: () => {
          throw new Error('getter down');
        },
      });
      await askUserTool.execute({ question: `does ${secret} apply?` }, ctx);
      const question = events.find((event) => event.type === 'question') as { question: string };
      expect(question.question).not.toContain(secret);
      expect(question.question).toContain('[redacted]');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('rejects options over 8000 chars at creation and accepts exactly 8000', async () => {
    const { ctx } = makeToolContext({ workspace, askAnswer: 'x' });
    await expect(
      askUserTool.execute({ question: 'q', options: ['a'.repeat(8_001)] }, ctx),
    ).rejects.toThrow(ToolInputError);
    const accepted = makeToolContext({ workspace, askAnswer: 'x' });
    await expect(
      askUserTool.execute({ question: 'q', options: ['a'.repeat(8_000)] }, accepted.ctx),
    ).resolves.toBeDefined();
  });

  it('reports dismissal when the answer is empty', async () => {
    const { ctx } = makeToolContext({ workspace, askAnswer: '   ' });
    const result = await askUserTool.execute({ question: 'Anyone there?' }, ctx);
    expect(result.output).toBe('The user dismissed the question without answering.');
  });

  it('is unavailable under the Vercel predicate', async () => {
    const saved = {
      VERCEL: process.env.VERCEL,
      VERCEL_ENV: process.env.VERCEL_ENV,
    };
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    try {
      const { ctx, events } = makeToolContext({ workspace, askAnswer: 'later' });
      await expect(askUserTool.execute({ question: 'Pick one' }, ctx)).rejects.toThrow(
        ToolInputError,
      );
      expect(events.some((event) => event.type === 'question')).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('rejects malformed questions', async () => {
    const { ctx } = makeToolContext({ workspace });
    await expect(askUserTool.execute({}, ctx)).rejects.toThrow(ToolInputError);
    await expect(
      askUserTool.execute({ question: 'q', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, ctx),
    ).rejects.toThrow(ToolInputError);
    await expect(askUserTool.execute({ question: '' }, ctx)).rejects.toThrow(ToolInputError);
  });
});

describe('subagent', () => {
  it('delegates to the runner and emits lifecycle logs', async () => {
    const calls: Array<{ description: string; prompt: string; maxTurns?: number }> = [];
    const { ctx, events } = makeToolContext({
      workspace,
      runSubagent: async (input) => {
        calls.push(input);
        return `summary for ${input.description}`;
      },
    });
    const result = await subagentTool.execute(
      { description: 'research', prompt: 'inspect repo', maxTurns: 5 },
      ctx,
    );
    expect(calls).toEqual([
      {
        description: 'research',
        prompt: 'inspect repo',
        maxTurns: 5,
        callId: 'call-1',
        toolCallInstanceId: 'call-1',
      },
    ]);
    expect(result.output).toBe('summary for research');
    const logs = events.filter((event) => event.type === 'subagent_log');
    expect(logs).toHaveLength(2);
  });

  it('redacts subagent_log messages while the runner receives the raw description', async () => {
    const secret = 'subagentlogsecret9';
    const calls: Array<Record<string, unknown>> = [];
    const { ctx, events } = makeToolContext({
      workspace,
      secrets: [secret],
      runSubagent: async (input) => {
        calls.push(input);
        return 'done';
      },
    });
    await subagentTool.execute({ description: `research ${secret}`, prompt: 'p' }, ctx);
    const logs = events.filter((event) => event.type === 'subagent_log');
    expect(logs).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(JSON.stringify(logs)).toContain('[redacted]');
    expect(calls[0]).toMatchObject({ description: `research ${secret}`, callId: 'call-1' });
  });

  it('masks the finish log with a start-time secret when the getter throws at finish', async () => {
    const secret = 'startonlysecretvalue42';
    let resolutions = 0;
    const { ctx, events } = makeToolContext({
      workspace,
      secrets: () => {
        resolutions += 1;
        if (resolutions === 1) return [secret];
        throw new Error('getter down at finish');
      },
      runSubagent: async () => 'done',
    });
    await subagentTool.execute({ description: `task ${secret}`, prompt: 'p' }, ctx);
    const logs = events.filter((event) => event.type === 'subagent_log');
    expect(logs).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(secret);
  });

  it('returns a placeholder when the subagent is silent', async () => {
    const { ctx } = makeToolContext({ workspace, runSubagent: async () => '   ' });
    const result = await subagentTool.execute({ description: 'd', prompt: 'p' }, ctx);
    expect(result.output).toBe('The subagent finished without returning a summary.');
  });

  it('rejects missing runner and malformed input', async () => {
    const { ctx } = makeToolContext({ workspace });
    await expect(subagentTool.execute({ description: 'd', prompt: 'p' }, ctx)).rejects.toThrow(
      /not available/,
    );
    const withRunner = makeToolContext({
      workspace,
      runSubagent: async () => 'ok',
    });
    await expect(
      subagentTool.execute({ description: '', prompt: 'p' }, withRunner.ctx),
    ).rejects.toThrow(ToolInputError);
    await expect(subagentTool.execute({ description: 'd' }, withRunner.ctx)).rejects.toThrow(
      ToolInputError,
    );
    await expect(
      subagentTool.execute({ description: 'd', prompt: 'p', maxTurns: 99 }, withRunner.ctx),
    ).rejects.toThrow(ToolInputError);
  });
});

describe('tool type helpers', () => {
  it('formats JSON and guards aborted signals', () => {
    expect(formatJson({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(text('out', { x: 1 })).toEqual({ output: 'out', data: { x: 1 } });
    expect(text('out')).toEqual({ output: 'out' });
    const controller = new AbortController();
    controller.abort();
    expect(() => assertUnaborted(controller.signal)).toThrow(/aborted/i);
    expect(() => assertUnaborted(new AbortController().signal)).not.toThrow();
  });

  it('builds provider tools and the prompt index', () => {
    const providerTools = toProviderTools(getToolsForRun());
    expect(providerTools[0]!.type).toBe('function');
    expect(providerTools[0]!.function.name).toBe('read_file');
    const index = toolIndexForPrompt(getToolsForRun());
    expect(index.split('\n')).toHaveLength(providerTools.length);
    expect(() => getTool('nonexistent' as never)).toThrow(/Unknown tool/);
  });
});
