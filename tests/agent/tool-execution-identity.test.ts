import { describe, expect, it } from 'vitest';
import { executeToolCall, type ToolExecutionContext } from '@/lib/agent/tool-execution';
import type { RunDeps } from '@/lib/agent/run-types';
import type { ToolDefinition } from '@/lib/tools/types';
import { getTool } from '@/lib/tools/registry';
import { RunRegistry } from '@/lib/agent/run-registry';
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

describe('toolCallInstanceId identity', () => {
  it('gives duplicate provider ids distinct persisted instance ids', async () => {
    const store = new HarnessStore(':memory:');
    try {
      const session = store.createSession({ model: 'test-model' });
      const message = store.appendMessage(session.id, 'assistant', '');
      const events: AgentEvent[] = [];
      const deps = makeDeps({
        sessionId: session.id,
        store,
        emit: (event) => events.push(event),
      });
      const ctx = makeCtx(deps, new Map([['write_file', writeTool]]), {
        persist: true,
        messageId: message.id,
      });
      const call = {
        id: 'shared',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'hi' }),
      };
      await executeToolCall(call, ctx);
      await executeToolCall(
        { ...call, arguments: JSON.stringify({ path: 'y.txt', content: 'yo' }) },
        ctx,
      );
      const stored = store.getSession(session.id)!.messages[0]!.toolCalls;
      expect(stored.map((record) => record.id)).toEqual(['shared', 'shared#2']);
      expect(stored.map((record) => record.toolCallInstanceId)).toEqual(['shared', 'shared#2']);
      const lifecycle = events.filter(
        (event) => event.type === 'tool_call' || event.type === 'tool_result',
      );
      expect(lifecycle.map((event) => event.toolCallInstanceId)).toEqual([
        'shared',
        'shared',
        'shared#2',
        'shared#2',
      ]);
      // Provider callId stays separate from row ids on every event.
      expect(lifecycle.every((event) => event.callId === 'shared')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('mints a UUID instance id when not persisted', async () => {
    const events: AgentEvent[] = [];
    const deps = makeDeps({ emit: (event) => events.push(event) });
    await executeToolCall(
      {
        id: 'prov-1',
        name: 'write_file',
        arguments: JSON.stringify({ path: 'x.txt', content: 'hi' }),
      },
      makeCtx(deps, new Map([['write_file', writeTool]])),
    );
    const toolCall = events.find((event) => event.type === 'tool_call')!;
    const toolResult = events.find((event) => event.type === 'tool_result')!;
    expect(toolCall.toolCallInstanceId).not.toBe('prov-1');
    expect(toolCall.toolCallInstanceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(toolResult.toolCallInstanceId).toBe(toolCall.toolCallInstanceId);
  });

  it('registers the approval before emitting approval_required with the same ids', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const events: AgentEvent[] = [];
    let pendingAtEmit: string[] = [];
    const deps = makeDeps({
      permissionMode: 'default',
      emit: (event) => {
        events.push(event);
        if (event.type === 'approval_required') {
          pendingAtEmit = registry.listPending('s1').approvals.map((item) => item.interactionId);
        }
      },
      requestApproval: (request, signal) => registry.requestApproval('s1', request, signal),
    });
    const execution = executeToolCall(
      { id: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'x.txt', content: 'hi' }) },
      makeCtx(deps, new Map([['write_file', writeTool]])),
    );
    // The emit happens synchronously after registration, before resolution.
    const required = events.find((event) => event.type === 'approval_required');
    expect(required).toMatchObject({ type: 'approval_required', callId: 'c1' });
    expect(pendingAtEmit).toEqual([required!.interactionId]);
    const pending = registry.listPending('s1').approvals[0]!;
    expect(pending).toMatchObject({
      callId: 'c1',
      interactionId: required!.interactionId,
      toolCallInstanceId: required!.toolCallInstanceId,
    });
    expect(registry.resolveApproval('s1', pending.callId, pending.interactionId, 'allow')).toBe(
      true,
    );
    await execution;
    const resolved = events.find((event) => event.type === 'approval_resolved');
    expect(resolved).toMatchObject({
      interactionId: required!.interactionId,
      toolCallInstanceId: required!.toolCallInstanceId,
    });
    registry.finish('s1', 'completed');
  });

  it('pairs question and question_answered with one interaction id', async () => {
    const events: AgentEvent[] = [];
    let captured: { interactionId?: string; toolCallInstanceId?: string } = {};
    const deps = makeDeps({
      emit: (event) => events.push(event),
      askUser: async (
        _question,
        _options,
        _callId,
        _optionIds,
        _displayOptions,
        interactionId,
        instanceId,
      ) => {
        captured = { interactionId, toolCallInstanceId: instanceId };
        return 'blue';
      },
    });
    const askTool = getTool('ask_user')!;
    await executeToolCall(
      {
        id: 'q1',
        name: 'ask_user',
        arguments: JSON.stringify({ question: 'Which?', options: ['red', 'blue'] }),
      },
      makeCtx(deps, new Map([['ask_user', askTool]])),
    );
    const question = events.find((event) => event.type === 'question')!;
    const answered = events.find((event) => event.type === 'question_answered')!;
    const toolCall = events.find((event) => event.type === 'tool_call')!;
    expect(typeof question.interactionId).toBe('string');
    expect(question.interactionId.length).toBeGreaterThan(0);
    expect(question.toolCallInstanceId).toBe(toolCall.toolCallInstanceId);
    expect(captured.interactionId).toBe(question.interactionId);
    expect(answered).toMatchObject({
      interactionId: question.interactionId,
      toolCallInstanceId: toolCall.toolCallInstanceId,
      answer: 'blue',
    });
    expect(captured.toolCallInstanceId).toBe(toolCall.toolCallInstanceId);
  });

  it('suppresses question_answered when ask_user validation fails before asking', async () => {
    const events: AgentEvent[] = [];
    let asked = false;
    const deps = makeDeps({
      emit: (event) => events.push(event),
      askUser: async () => {
        asked = true;
        return 'x';
      },
    });
    const askTool = getTool('ask_user')!;
    await executeToolCall(
      { id: 'q1', name: 'ask_user', arguments: JSON.stringify({}) },
      makeCtx(deps, new Map([['ask_user', askTool]])),
    );
    expect(asked).toBe(false);
    expect(events.some((event) => event.type === 'question')).toBe(false);
    expect(events.some((event) => event.type === 'question_answered')).toBe(false);
  });

  it('carries the instance id on tool-emitted subagent logs', async () => {
    const events: AgentEvent[] = [];
    const deps = makeDeps({
      emit: (event) => events.push(event),
      runSubagent: async () => 'summary',
    });
    const subagentTool = getTool('subagent')!;
    await executeToolCall(
      {
        id: 'sub-1',
        name: 'subagent',
        arguments: JSON.stringify({ description: 'research', prompt: 'look' }),
      },
      makeCtx(deps, new Map([['subagent', subagentTool]])),
    );
    const toolCall = events.find((event) => event.type === 'tool_call')!;
    const logs = events.filter((event) => event.type === 'subagent_log');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every((event) => event.toolCallInstanceId === toolCall.toolCallInstanceId)).toBe(
      true,
    );
  });
});
