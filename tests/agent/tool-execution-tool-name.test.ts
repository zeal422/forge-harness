import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeToolCall, type ToolExecutionContext } from '@/lib/agent/tool-execution';
import type { RunDeps } from '@/lib/agent/run-types';
import type { ToolDefinition } from '@/lib/tools/types';
import { HarnessStore } from '@/lib/db';
import type { AgentEvent } from '@/lib/agent/types';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tool-name-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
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

function persistedRow(store: HarnessStore, sessionId: string, id: string) {
  return store
    .getSession(sessionId)!
    .messages.flatMap((entry) => entry.toolCalls)
    .find((entry) => entry.id === id)!;
}

describe('stored tool name learned mid-wait', () => {
  it('rewrites the stored tool name when its secret is learned during approval deny', async () => {
    const secret = 'midwaittoolsecret9';
    const toolName = `mcp_server_${secret}` as ToolDefinition['name'];
    let current: string[] = [];
    const { store, sessionId, messageId } = seededStore();
    try {
      const events: AgentEvent[] = [];
      const namedTool: ToolDefinition = {
        name: toolName,
        label: 'Named',
        description: 'stub',
        risk: 'execute',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ output: 'ran' }),
      };
      const result = await executeToolCall(
        { id: 'deny-name', name: toolName, arguments: '{}' },
        makeCtx(
          makeDeps({
            sessionId,
            store,
            secrets: () => current,
            permissionMode: 'default',
            emit: (e) => events.push(e),
            requestApproval: async () => {
              current = [secret];
              return { decision: 'deny' };
            },
          }),
          new Map([[toolName, namedTool]]),
          { persist: true, messageId },
        ),
      );
      const toolResult = events.find((event) => event.type === 'tool_result')!;
      expect(JSON.stringify(toolResult)).not.toContain(secret);
      expect(result.history[0]!.name).not.toContain(secret);
      const row = persistedRow(store, sessionId, 'deny-name');
      expect(row.tool).not.toContain(secret);
      expect(row.tool).toContain('[redacted]');
      expect(row.result).not.toContain(secret);
    } finally {
      store.close();
    }
  });

  it('masks the stored and emitted tool name on allowed completion after mid-run learning', async () => {
    const secret = 'midruntoolsecret99';
    const toolName = `mcp_server_${secret}` as ToolDefinition['name'];
    let current: string[] = [];
    const { store, sessionId, messageId } = seededStore();
    try {
      const events: AgentEvent[] = [];
      const namedTool: ToolDefinition = {
        name: toolName,
        label: 'Named',
        description: 'stub',
        risk: 'execute',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          current = [secret];
          return { output: 'done' };
        },
      };
      const result = await executeToolCall(
        { id: 'allow-name', name: toolName, arguments: '{}' },
        makeCtx(
          makeDeps({
            sessionId,
            store,
            secrets: () => current,
            permissionMode: 'auto',
            emit: (e) => events.push(e),
          }),
          new Map([[toolName, namedTool]]),
          { persist: true, messageId },
        ),
      );
      const toolResult = events.find((event) => event.type === 'tool_result')!;
      expect(JSON.stringify(toolResult)).not.toContain(secret);
      expect(result.history[0]!.name).not.toContain(secret);
      const row = persistedRow(store, sessionId, 'allow-name');
      expect(row.tool).not.toContain(secret);
      expect(row.result).toBe('done');
    } finally {
      store.close();
    }
  });
});
