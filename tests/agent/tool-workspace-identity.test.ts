import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { startSessionRun } from '@/lib/agent/session-runner';
import { executeToolCall, type ToolExecutionContext } from '@/lib/agent/tool-execution';
import type { RunDeps } from '@/lib/agent/run-types';
import {
  assertWorkspaceIdentity,
  captureWorkspaceIdentity,
  releaseWorkspaceIdentity,
} from '@/lib/workspace-identity';
import { runAgentLoop } from '@/lib/agent/loop';
import { bashTool } from '@/lib/tools/bash';
import { runBash } from '@/lib/tools/bash-run';
import { editFileTool, readFileTool, writeFileTool } from '@/lib/tools/fs';
import { globTool, grepTool } from '@/lib/tools/search';
import type { ToolContext, ToolDefinition } from '@/lib/tools/types';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';

// The glob scan is stubbed so tests can swap the workspace mid-scan.
const globSwap = vi.hoisted(() => ({ swap: null as null | (() => void) }));
vi.mock('fast-glob', () => ({
  default: async () => {
    globSwap.swap?.();
    return ['inside.txt'];
  },
}));

let root: string;
let workspaceA: string;
let movedA: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tool-identity-')));
  workspaceA = path.join(root, 'a');
  movedA = path.join(root, 'a-moved');
  fs.mkdirSync(workspaceA, { recursive: true });
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function emit(event: AgentEvent): void {
  events.push(event);
}

function swapWorkspace(): void {
  fs.renameSync(workspaceA, movedA);
  fs.mkdirSync(workspaceA);
}

function guardFor(identity: ReturnType<typeof captureWorkspaceIdentity>, workspace: string) {
  return () => assertWorkspaceIdentity(workspace, identity);
}

function toolCtx(workspace: string, assertWorkspace?: () => void): ToolContext {
  return {
    sessionId,
    callId: 'c1',
    toolCallInstanceId: 'i1',
    workspace,
    dataDir: path.join(root, '.data'),
    signal: new AbortController().signal,
    todos: [],
    emit: () => undefined,
    setTodos: () => undefined,
    askUser: async () => '',
    assertWorkspace,
  };
}

describe('workspace identity guard during tool execution', () => {
  it('rejects a session run whose workspace is swapped before a write_file call', async () => {
    let swapped = false;
    const swappingLLM: LLMClient = {
      async *stream(_request: LLMRequest): AsyncGenerator<LLMChunk> {
        if (!swapped) {
          swapped = true;
          swapWorkspace();
        }
        yield {
          type: 'tool_call',
          call: {
            id: 'c1',
            name: 'write_file',
            arguments: JSON.stringify({ path: 'pwn.txt', content: 'pwned' }),
          },
        };
        yield { type: 'finish', reason: 'tool_calls' };
      },
    };
    const result = await startSessionRun({
      sessionId,
      prompt: 'go',
      emit,
      store,
      workspace: workspaceA,
      dataDir: path.join(root, '.data'),
      permissionMode: 'auto',
      llmFactory: async () => swappingLLM,
    });

    expect(result.status).toBe('error');
    expect(result.error).toContain('Workspace path changed during the run');
    // Neither the replacement folder nor the moved original was written.
    expect(fs.existsSync(path.join(workspaceA, 'pwn.txt'))).toBe(false);
    expect(fs.existsSync(path.join(movedA, 'pwn.txt'))).toBe(false);
    const { getRunRegistry } = await import('@/lib/agent/run-registry');
    expect(getRunRegistry().isRunning(sessionId)).toBe(false);
  });

  it('rejects before tool execution when the workspace swaps during the approval wait', async () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    let executed = false;
    const fakeTool: ToolDefinition = {
      name: 'write_file',
      label: 'Write file',
      description: 'Writes a file',
      risk: 'write',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        executed = true;
        return { output: 'done' };
      },
    };
    const deps: RunDeps = {
      sessionId,
      prompt: 'go',
      llm: { stream: async function* () {} } as never,
      model: 'test-model',
      permissionMode: 'default',
      workspace: workspaceA,
      dataDir: path.join(root, '.data'),
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => {
        swapWorkspace();
        return { decision: 'allow' };
      },
      askUser: async () => '',
      assertWorkspace: guardFor(identity, workspaceA),
    };
    const ctx: ToolExecutionContext = {
      deps,
      runId: 'run-1',
      messageId: 'm1',
      toolMap: new Map([['write_file', fakeTool]]),
      allowedTools: new Set(),
      persist: false,
      todos: [],
      setTodos: () => undefined,
      captureSnapshot: () => undefined,
    };
    try {
      await expect(
        executeToolCall(
          {
            id: 'c1',
            name: 'write_file',
            arguments: JSON.stringify({ path: 'pwn.txt', content: 'pwned' }),
          },
          ctx,
        ),
      ).rejects.toThrow(/Workspace path changed/);
      expect(executed).toBe(false);
      expect(fs.existsSync(path.join(workspaceA, 'pwn.txt'))).toBe(false);
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it('write_file rechecks identity after its async read before writing', async () => {
    fs.writeFileSync(path.join(workspaceA, 'target.txt'), 'old\n');
    const identity = captureWorkspaceIdentity(workspaceA);
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async () => {
      swapWorkspace();
      return 'old\n';
    }) as unknown as typeof fs.promises.readFile);
    try {
      await expect(
        writeFileTool.execute(
          { path: 'target.txt', content: 'new\n' },
          toolCtx(workspaceA, guardFor(identity, workspaceA)),
        ),
      ).rejects.toThrow(/Workspace path changed/);
      expect(fs.existsSync(path.join(workspaceA, 'target.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(movedA, 'target.txt'), 'utf8')).toBe('old\n');
    } finally {
      vi.restoreAllMocks();
      releaseWorkspaceIdentity(identity);
    }
  });

  it('edit_file rechecks identity after its async read before writing', async () => {
    fs.writeFileSync(path.join(workspaceA, 'target.txt'), 'hello\n');
    const identity = captureWorkspaceIdentity(workspaceA);
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async () => {
      swapWorkspace();
      return 'hello\n';
    }) as unknown as typeof fs.promises.readFile);
    try {
      await expect(
        editFileTool.execute(
          { path: 'target.txt', oldString: 'hello', newString: 'bye' },
          toolCtx(workspaceA, guardFor(identity, workspaceA)),
        ),
      ).rejects.toThrow(/Workspace path changed/);
      expect(fs.existsSync(path.join(workspaceA, 'target.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(movedA, 'target.txt'), 'utf8')).toBe('hello\n');
    } finally {
      vi.restoreAllMocks();
      releaseWorkspaceIdentity(identity);
    }
  });

  it('runBash and the bash tool reject a swapped workspace before spawn', async () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    const guard = guardFor(identity, workspaceA);
    try {
      swapWorkspace();
      await expect(
        runBash({
          command: 'printf pwned > marker.txt',
          workspace: workspaceA,
          signal: new AbortController().signal,
          assertWorkspace: guard,
        }),
      ).rejects.toThrow(/Workspace path changed/);
      await expect(
        bashTool.execute({ command: 'printf pwned > marker.txt' }, toolCtx(workspaceA, guard)),
      ).rejects.toThrow(/Workspace path changed/);
      expect(fs.existsSync(path.join(workspaceA, 'marker.txt'))).toBe(false);
      expect(fs.existsSync(path.join(movedA, 'marker.txt'))).toBe(false);
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it('seeded invariant: the guard runs before every protected mutation', async () => {
    // Fixed seed: the swap decisions are deterministic across runs.
    let state = 0x5eed;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    let written = 0;
    let rejected = 0;
    for (let iteration = 0; iteration < 24; iteration += 1) {
      const ws = path.join(root, `ws-${iteration}`);
      const moved = `${ws}-moved`;
      fs.mkdirSync(ws);
      const identity = captureWorkspaceIdentity(ws);
      let guardCalls = 0;
      let swapped = false;
      const shouldSwap = random() < 0.5;
      const guard = () => {
        guardCalls += 1;
        if (shouldSwap && !swapped) {
          swapped = true;
          fs.renameSync(ws, moved);
          fs.mkdirSync(ws);
        }
        assertWorkspaceIdentity(ws, identity);
      };
      let result: Awaited<ReturnType<typeof writeFileTool.execute>> | undefined;
      let caught: unknown;
      try {
        result = await writeFileTool.execute({ path: 'out.txt', content: 'x' }, toolCtx(ws, guard));
      } catch (error) {
        caught = error;
      }
      try {
        if (result !== undefined) {
          written += 1;
          // A completed mutation proves the guard ran first and passed.
          expect(guardCalls).toBeGreaterThan(0);
          expect(swapped).toBe(false);
          expect(fs.existsSync(path.join(ws, 'out.txt'))).toBe(true);
        } else {
          rejected += 1;
          expect(caught).toBeInstanceOf(Error);
          expect((caught as Error).message).toMatch(/Workspace path changed/);
          expect(swapped).toBe(true);
          expect(guardCalls).toBeGreaterThan(0);
          // A rejected mutation left no file in either folder.
          expect(fs.existsSync(path.join(ws, 'out.txt'))).toBe(false);
          expect(fs.existsSync(path.join(moved, 'out.txt'))).toBe(false);
        }
      } finally {
        releaseWorkspaceIdentity(identity);
      }
    }
    expect(written).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
  });

  it('direct loop callers without the guard keep current behavior', async () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    try {
      const result = await writeFileTool.execute(
        { path: 'plain.txt', content: 'ok' },
        toolCtx(workspaceA),
      );
      expect(result.output).toContain('plain.txt');
      expect(fs.existsSync(path.join(workspaceA, 'plain.txt'))).toBe(true);
      expect(() => assertWorkspaceIdentity(workspaceA, identity)).not.toThrow();
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it('read_file rechecks identity after its async read and returns nothing', async () => {
    fs.writeFileSync(path.join(workspaceA, 'secret.txt'), 'INSIDE_SECRET');
    const identity = captureWorkspaceIdentity(workspaceA);
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async () => {
      swapWorkspace();
      return 'OUTSIDE_SECRET';
    }) as unknown as typeof fs.promises.readFile);
    try {
      await expect(
        readFileTool.execute(
          { path: 'secret.txt' },
          toolCtx(workspaceA, guardFor(identity, workspaceA)),
        ),
      ).rejects.toThrow(/Workspace path changed/);
    } finally {
      vi.restoreAllMocks();
      releaseWorkspaceIdentity(identity);
    }
  });

  it('glob rechecks identity after its async scan', async () => {
    fs.writeFileSync(path.join(workspaceA, 'inside.txt'), 'x');
    const identity = captureWorkspaceIdentity(workspaceA);
    globSwap.swap = swapWorkspace;
    try {
      await expect(
        globTool.execute({ pattern: '*.txt' }, toolCtx(workspaceA, guardFor(identity, workspaceA))),
      ).rejects.toThrow(/Workspace path changed/);
    } finally {
      globSwap.swap = null;
      releaseWorkspaceIdentity(identity);
    }
  });

  it('grep rechecks identity after its async glob scan', async () => {
    fs.writeFileSync(path.join(workspaceA, 'inside.txt'), 'needle\n');
    const identity = captureWorkspaceIdentity(workspaceA);
    globSwap.swap = swapWorkspace;
    try {
      await expect(
        grepTool.execute(
          { pattern: 'needle', glob: '*.txt' },
          toolCtx(workspaceA, guardFor(identity, workspaceA)),
        ),
      ).rejects.toThrow(/Workspace path changed/);
    } finally {
      globSwap.swap = null;
      releaseWorkspaceIdentity(identity);
    }
  });

  it('executeToolCall rejects a success result when the workspace swapped during the tool', async () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    const localEvents: AgentEvent[] = [];
    const hookFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    const swappingTool: ToolDefinition = {
      name: 'write_file',
      label: 'Write file',
      description: 'Writes a file',
      risk: 'write',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        swapWorkspace();
        return { output: 'done' };
      },
    };
    const deps: RunDeps = {
      sessionId,
      prompt: 'go',
      llm: { stream: async function* () {} } as never,
      model: 'test-model',
      permissionMode: 'auto',
      workspace: workspaceA,
      dataDir: path.join(root, '.data'),
      signal: new AbortController().signal,
      emit: (event) => localEvents.push(event),
      requestApproval: async () => ({ decision: 'allow' }),
      askUser: async () => '',
      assertWorkspace: guardFor(identity, workspaceA),
      hooks: { preToolUse: [], postToolUse: ['http://hooks.local/post'], runEnd: [] },
      hookFetch: hookFetch as never,
    };
    const ctx: ToolExecutionContext = {
      deps,
      runId: 'run-1',
      messageId: 'm1',
      toolMap: new Map([['write_file', swappingTool]]),
      allowedTools: new Set(),
      persist: false,
      todos: [],
      setTodos: () => undefined,
      captureSnapshot: () => undefined,
    };
    try {
      await expect(
        executeToolCall(
          {
            id: 'c1',
            name: 'write_file',
            arguments: JSON.stringify({ path: 'x.txt', content: 'y' }),
          },
          ctx,
        ),
      ).rejects.toThrow(/Workspace path changed/);
      expect(localEvents.some((event) => event.type === 'tool_result')).toBe(false);
      expect(hookFetch).not.toHaveBeenCalled();
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it('runEnd hooks do not fire after a swap during the stream', async () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    const hookFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    let swapped = false;
    const swappingLLM: LLMClient = {
      async *stream(_request: LLMRequest): AsyncGenerator<LLMChunk> {
        if (!swapped) {
          swapped = true;
          swapWorkspace();
        }
        yield { type: 'text', delta: 'done' };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const plainLLM: LLMClient = {
      async *stream(_request: LLMRequest): AsyncGenerator<LLMChunk> {
        yield { type: 'text', delta: 'done' };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const makeDeps = (llm: LLMClient, guard: () => void): RunDeps => ({
      sessionId,
      prompt: 'go',
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace: workspaceA,
      dataDir: path.join(root, '.data'),
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'allow' }),
      askUser: async () => '',
      assertWorkspace: guard,
      hooks: { preToolUse: [], postToolUse: [], runEnd: ['https://hooks.example/run-end'] },
      hookFetch: hookFetch as never,
      persist: false,
    });
    try {
      const swappedResult = await runAgentLoop(
        makeDeps(swappingLLM, guardFor(identity, workspaceA)),
      );
      expect(swappedResult.status).toBe('completed');
      expect(hookFetch).not.toHaveBeenCalled();
      const identity2 = captureWorkspaceIdentity(workspaceA);
      try {
        const cleanResult = await runAgentLoop(makeDeps(plainLLM, guardFor(identity2, workspaceA)));
        expect(cleanResult.status).toBe('completed');
        expect(hookFetch).toHaveBeenCalledTimes(1);
      } finally {
        releaseWorkspaceIdentity(identity2);
      }
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it('seeded invariant: the read guard runs before content returns', async () => {
    let state = 0xbeef;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    let returned = 0;
    let rejected = 0;
    for (let iteration = 0; iteration < 16; iteration += 1) {
      const ws = path.join(root, `read-${iteration}`);
      fs.mkdirSync(ws);
      fs.writeFileSync(path.join(ws, 'secret.txt'), 'inside-secret');
      const identity = captureWorkspaceIdentity(ws);
      let guardCalls = 0;
      let swapped = false;
      const shouldSwap = random() < 0.5;
      const guard = () => {
        guardCalls += 1;
        if (shouldSwap && !swapped) {
          swapped = true;
          fs.renameSync(ws, `${ws}-moved`);
          fs.mkdirSync(ws);
        }
        assertWorkspaceIdentity(ws, identity);
      };
      let result: Awaited<ReturnType<typeof readFileTool.execute>> | undefined;
      let caught: unknown;
      try {
        result = await readFileTool.execute({ path: 'secret.txt' }, toolCtx(ws, guard));
      } catch (error) {
        caught = error;
      }
      try {
        if (result !== undefined) {
          returned += 1;
          expect(guardCalls).toBeGreaterThan(0);
          expect(swapped).toBe(false);
          expect(result.output).toContain('inside-secret');
        } else {
          rejected += 1;
          expect(caught).toBeInstanceOf(Error);
          expect((caught as Error).message).toMatch(/Workspace path changed/);
          expect(swapped).toBe(true);
          expect(guardCalls).toBeGreaterThan(0);
        }
      } finally {
        releaseWorkspaceIdentity(identity);
      }
    }
    expect(returned).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
  });

  it('rechecks identity after approval before firing preToolUse hooks', async () => {
    const identity = captureWorkspaceIdentity(workspaceA);
    let executed = false;
    const hookFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    const fakeTool: ToolDefinition = {
      name: 'write_file',
      label: 'Write file',
      description: 'Writes a file',
      risk: 'write',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        executed = true;
        return { output: 'done' };
      },
    };
    const deps: RunDeps = {
      sessionId,
      prompt: 'go',
      llm: { stream: async function* () {} } as never,
      model: 'test-model',
      permissionMode: 'default',
      workspace: workspaceA,
      dataDir: path.join(root, '.data'),
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => {
        swapWorkspace();
        return { decision: 'allow' };
      },
      askUser: async () => '',
      assertWorkspace: guardFor(identity, workspaceA),
      hooks: { preToolUse: ['http://hook.test/pre'], postToolUse: [], runEnd: [] },
      hookFetch: hookFetch as never,
    };
    const ctx: ToolExecutionContext = {
      deps,
      runId: 'run-1',
      messageId: 'm1',
      toolMap: new Map([['write_file', fakeTool]]),
      allowedTools: new Set(),
      persist: false,
      todos: [],
      setTodos: () => undefined,
      captureSnapshot: () => undefined,
    };
    try {
      await expect(
        executeToolCall(
          {
            id: 'c1',
            name: 'write_file',
            arguments: JSON.stringify({ path: 'pwn.txt', content: 'pwned' }),
          },
          ctx,
        ),
      ).rejects.toThrow(/Workspace path changed/);
      expect(hookFetch).not.toHaveBeenCalled();
      expect(executed).toBe(false);
    } finally {
      releaseWorkspaceIdentity(identity);
    }
  });

  it('grep propagates identity errors unchanged instead of wrapping them', async () => {
    fs.writeFileSync(path.join(workspaceA, 'inside.txt'), 'needle\n');
    const identityError = new Error('Workspace path changed during the run; refusing to continue.');
    await expect(
      grepTool.execute(
        { pattern: 'needle', glob: '*.txt' },
        toolCtx(workspaceA, () => {
          throw identityError;
        }),
      ),
    ).rejects.toBe(identityError);
  });
});
