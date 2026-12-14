import { describe, expect, it, vi } from 'vitest';
import { executeToolCall, type ToolExecutionContext } from '@/lib/agent/tool-execution';
import type { RunDeps } from '@/lib/agent/run-types';
import type { ToolDefinition } from '@/lib/tools/types';
import { getTool } from '@/lib/tools/registry';
import { createSubagentRunner } from '@/lib/agent/subagent';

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
