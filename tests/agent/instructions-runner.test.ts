import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { procfsAvailable } from '../helpers/procfs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { startSessionRun } from '@/lib/agent/session-runner';
import { createSessionRunSubagent } from '@/lib/agent/session-subagent';
import { collectProjectInstructions } from '@/lib/agent/prompts';
import { runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';

class ScriptedLLM implements LLMClient {
  readonly requests: LLMRequest[] = [];

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    this.requests.push({ ...request, messages: [...request.messages] });
    yield { type: 'text', delta: 'ok' };
    yield {
      type: 'usage',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    };
    yield { type: 'finish', reason: 'stop' };
  }
}

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];
let previousGlobal: string | undefined;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-instr-run-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
  previousGlobal = process.env.FORGE_GLOBAL_INSTRUCTIONS;
  process.env.FORGE_GLOBAL_INSTRUCTIONS = path.join(workspace, 'missing-global.md');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousGlobal === undefined) delete process.env.FORGE_GLOBAL_INSTRUCTIONS;
  else process.env.FORGE_GLOBAL_INSTRUCTIONS = previousGlobal;
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeRule(name: string, content: string): void {
  const dir = path.join(workspace, '.forge', 'rules');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), content);
}

async function runOnce(permissionMode: 'auto' | 'plan') {
  const llm = new ScriptedLLM();
  const result = await startSessionRun({
    sessionId,
    prompt: 'go',
    permissionMode,
    emit: (event) => events.push(event),
    store,
    workspace,
    dataDir: path.join(workspace, '.data'),
    llmFactory: async () => llm,
  });
  const warning = events.find((event) => event.type === 'config_warning') as
    { messages: string[] } | undefined;
  const systemMessages = (llm.requests[0]?.messages ?? [])
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n');
  return { result, llm, warning, systemMessages };
}

describe('instruction snapshot in session runs', () => {
  it.skipIf(!procfsAvailable)(
    'surfaces rule loader diagnostics as config warnings in auto and plan modes',
    async () => {
      writeRule('broken', '---\ndescription: Broken\n---\n\nbody without paths\n');
      for (const mode of ['auto', 'plan'] as const) {
        events = [];
        const { result, warning } = await runOnce(mode);
        expect(result.status).toBe('completed');
        expect(warning?.messages.join('\n')).toContain('broken.md: the paths field is required');
      }
    },
  );

  it('injects global and root guidance from the runner snapshot in plan mode', async () => {
    const globalFile = path.join(workspace, 'global.md');
    fs.writeFileSync(globalFile, 'GLOBALRUNNERGUIDE');
    process.env.FORGE_GLOBAL_INSTRUCTIONS = globalFile;
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'ROOTRUNNERGUIDE');
    const { result, systemMessages } = await runOnce('plan');
    expect(result.status).toBe('completed');
    expect(systemMessages).toContain('GLOBALRUNNERGUIDE');
    expect(systemMessages).toContain('ROOTRUNNERGUIDE');
    expect(systemMessages).toContain('Instruction precedence, lowest to highest');
  });

  it.skipIf(!procfsAvailable)(
    'collects instructions once in the runner instead of re-reading in the loop',
    async () => {
      fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'ROOTRUNNERGUIDE');
      const opendirSpy = vi.spyOn(fs, 'opendirSync');
      const { result, systemMessages } = await runOnce('auto');
      expect(result.status).toBe('completed');
      expect(systemMessages).toContain('ROOTRUNNERGUIDE');
      const workspaceRootReads = opendirSpy.mock.calls.filter(
        (call) =>
          call[0] === path.resolve(workspace) ||
          (typeof call[0] === 'string' && call[0].startsWith('/proc/self/fd/')),
      );
      expect(workspaceRootReads).toHaveLength(1);
    },
  );

  it('propagates the snapshot to subagents without re-reading the workspace', async () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'SNAPSHOTGUIDE');
    const snapshot = collectProjectInstructions(workspace);
    expect(snapshot?.content).toBe('SNAPSHOTGUIDE');
    // Deleting the source file proves the subagent renders from the
    // snapshot: a re-read would find nothing.
    fs.rmSync(path.join(workspace, 'AGENTS.md'));

    const llm = new ScriptedLLM();
    const { runSubagent } = createSessionRunSubagent({
      sessionId,
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      emit: () => undefined,
      allowedTools: new Set(),
      permissionRules: [],
      dynamicTools: [],
      hooks: { preToolUse: [], postToolUse: [], runEnd: [] },
      customAgents: [],
      skills: [],
      instructions: snapshot,
      getConfiguredSecrets: () => [],
    });
    const result = await runSubagent({ description: 'look', prompt: 'inspect' });
    expect(result).toBe('ok');
    const systemMessages = (llm.requests[0]?.messages ?? [])
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n');
    expect(systemMessages).toContain('SNAPSHOTGUIDE');
  });

  it('includes instruction files generated by the sandbox setup phase', async () => {
    store.setWorkspaceTrust(workspace, true);
    fs.writeFileSync(
      path.join(workspace, 'forge.json'),
      JSON.stringify({
        sandbox: {
          mode: 'namespace',
          network: false,
          setup: ['printf SETUPGUIDE > AGENTS.md'],
        },
      }),
    );
    const { result, systemMessages } = await runOnce('auto');
    expect(result.status).toBe('completed');
    expect(fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')).toContain('SETUPGUIDE');
    expect(systemMessages).toContain('SETUPGUIDE');
  });

  it('skips setup in plan mode but still collects existing instructions', async () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'EXISTINGGUIDE');
    fs.writeFileSync(
      path.join(workspace, 'forge.json'),
      JSON.stringify({
        sandbox: {
          mode: 'namespace',
          network: false,
          setup: ['printf SETUPGUIDE > AGENTS.md'],
        },
      }),
    );
    const { result, systemMessages } = await runOnce('plan');
    expect(result.status).toBe('completed');
    expect(systemMessages).toContain('EXISTINGGUIDE');
    expect(systemMessages).not.toContain('SETUPGUIDE');
  });
});

describe('direct runAgentLoop instruction diagnostics', () => {
  async function runDirect(overrides: Partial<RunDeps>) {
    const directEvents: AgentEvent[] = [];
    const llm = new ScriptedLLM();
    const result = await runAgentLoop({
      sessionId,
      prompt: 'go',
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: path.join(workspace, '.data'),
      signal: new AbortController().signal,
      emit: (event) => directEvents.push(event),
      requestApproval: async () => ({ decision: 'allow' }) as const,
      askUser: async () => '',
      ...overrides,
    });
    return { result, directEvents };
  }

  function warningsOf(directEvents: AgentEvent[]): string[][] {
    return directEvents
      .filter((event) => event.type === 'config_warning')
      .map((event) => (event as { messages: string[] }).messages);
  }

  it('surfaces collected diagnostics when instructions are omitted', async () => {
    const globalDir = path.join(workspace, 'global-is-a-directory');
    fs.mkdirSync(globalDir, { recursive: true });
    process.env.FORGE_GLOBAL_INSTRUCTIONS = globalDir;
    const { result, directEvents } = await runDirect({});
    expect(result.status).toBe('completed');
    const warnings = warningsOf(directEvents);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.join('\n')).toContain('is not a regular file');
  });

  it('does not re-emit diagnostics for a supplied snapshot with errors', async () => {
    const globalDir = path.join(workspace, 'global-is-a-directory');
    fs.mkdirSync(globalDir, { recursive: true });
    process.env.FORGE_GLOBAL_INSTRUCTIONS = globalDir;
    const { result, directEvents } = await runDirect({
      instructions: {
        file: null,
        content: '',
        truncated: false,
        errors: ['snapshot-only diagnostic'],
      },
    });
    expect(result.status).toBe('completed');
    expect(warningsOf(directEvents)).toEqual([]);
  });

  it('does not emit diagnostics when a null snapshot was supplied', async () => {
    const globalDir = path.join(workspace, 'global-is-a-directory');
    fs.mkdirSync(globalDir, { recursive: true });
    process.env.FORGE_GLOBAL_INSTRUCTIONS = globalDir;
    const { result, directEvents } = await runDirect({ instructions: null });
    expect(result.status).toBe('completed');
    expect(warningsOf(directEvents)).toEqual([]);
  });
});
