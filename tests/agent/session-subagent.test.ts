import { describe, expect, it } from 'vitest';
import { createSessionRunSubagent } from '@/lib/agent/session-subagent';
import type { AgentEvent, LLMClient } from '@/lib/agent/types';

const llm: LLMClient = {
  stream: async function* () {
    yield { type: 'text', delta: 'subagent answer' } as const;
    yield {
      type: 'usage',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    } as const;
    yield { type: 'finish', reason: 'stop' } as const;
  },
};

function makeSubagent(events: AgentEvent[]) {
  return createSessionRunSubagent({
    sessionId: 's1',
    llm,
    model: 'test-model',
    permissionMode: 'auto',
    workspace: '/tmp',
    dataDir: '/tmp',
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    allowedTools: new Set(),
    permissionRules: [],
    dynamicTools: [],
    hooks: { preToolUse: [], postToolUse: [], runEnd: [] },
    customAgents: [],
    skills: [],
    instructions: null,
    getConfiguredSecrets: () => [],
  });
}

describe('createSessionRunSubagent defaults', () => {
  it('runs foreground and background subagents without an injected registry', async () => {
    const events: AgentEvent[] = [];
    const { runSubagent, backgroundTasks } = makeSubagent(events);
    const foreground = await runSubagent({
      description: 'foreground task',
      prompt: 'look things up',
      callId: 'call-1',
    });
    expect(foreground).toBe('subagent answer');

    const started = await runSubagent({
      description: 'background task',
      prompt: 'look things up',
      callId: 'call-2',
      background: true,
    });
    expect(started).toContain('started in the background');
    const finished = await backgroundTasks.waitAll(5_000);
    expect(finished).toHaveLength(1);
    expect(finished[0]!.result).toBe('subagent answer');

    const withInstance = await runSubagent({
      description: 'instanced task',
      prompt: 'look things up',
      callId: 'call-3',
      toolCallInstanceId: 'inst-3',
      background: true,
    });
    expect(withInstance).toContain('started in the background');
    const logs = events.filter((event) => event.type === 'subagent_log');
    expect(logs.some((event) => event.toolCallInstanceId === 'inst-3')).toBe(true);
    expect(logs.some((event) => !('toolCallInstanceId' in event))).toBe(true);
    await backgroundTasks.waitAll(5_000);
  });
});
