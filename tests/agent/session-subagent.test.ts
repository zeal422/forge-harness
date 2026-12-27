import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { createSessionRunSubagent } from '@/lib/agent/session-subagent';
import { startSessionRun } from '@/lib/agent/session-runner';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';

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

/** Main loop calls the subagent tool; the child loop tries one write. */
class RoutingLLM implements LLMClient {
  mainCalls = 0;
  subCalls = 0;

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    const isSub = request.messages.some(
      (message) => message.role === 'user' && message.content.startsWith('child task'),
    );
    if (isSub) {
      if (this.subCalls++ === 0) {
        yield {
          type: 'tool_call',
          call: {
            id: 'w1',
            name: 'write_file',
            arguments: JSON.stringify({ path: 'x.md', content: 'pwned' }),
          },
        } as const;
      } else {
        yield { type: 'text', delta: 'child done' } as const;
      }
    } else if (this.mainCalls++ === 0) {
      yield {
        type: 'tool_call',
        call: {
          id: 's1',
          name: 'subagent',
          arguments: JSON.stringify({ description: 'child task', prompt: 'write the file' }),
        },
      } as const;
    } else {
      yield { type: 'text', delta: 'done' } as const;
    }
    yield { type: 'usage', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    yield { type: 'finish', reason: 'stop' } as const;
  }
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

describe('session runner hookFetch producer wiring', () => {
  let workspace: string;
  let store: HarnessStore;

  afterEach(() => {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('forwards injected hookFetch so a hook deny stops the child tool', async () => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-hookfetch-')));
    store = new HarnessStore(':memory:');
    store.setWorkspaceTrust(workspace, true);
    const session = store.createSession({ model: 'test-model' });
    fs.writeFileSync(
      path.join(workspace, 'forge.json'),
      JSON.stringify({ hooks: { preToolUse: ['http://hook.test/pre'] } }),
      'utf8',
    );
    const seenTools: string[] = [];
    const hookFetch = vi.fn(async (_input: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { tool?: string };
      seenTools.push(payload.tool ?? '');
      return payload.tool === 'write_file'
        ? new Response(JSON.stringify({ decision: 'deny', reason: 'writes blocked' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('{}', { status: 200 });
    });
    const result = await startSessionRun({
      sessionId: session.id,
      prompt: 'go',
      emit: () => undefined,
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      permissionMode: 'auto',
      llmFactory: async () => new RoutingLLM(),
      hookFetch,
    });
    expect(result.status).toBe('completed');
    expect(hookFetch).toHaveBeenCalled();
    expect(seenTools).toContain('subagent');
    expect(seenTools).toContain('write_file');
    expect(fs.existsSync(path.join(workspace, 'x.md'))).toBe(false);
  });
});
