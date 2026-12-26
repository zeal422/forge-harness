import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import { MAX_SKILL_WALK_PER_DIR, loadWorkspaceSkills } from '@/lib/agent/skills';
import { startSessionRun } from '@/lib/agent/session-runner';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';
import { procfsAvailable } from '../helpers/procfs';

interface ScriptedResponse {
  text?: string;
  calls?: ProviderToolCall[];
}

class ScriptedLLM implements LLMClient {
  private index = 0;
  readonly requests: LLMRequest[] = [];

  constructor(private responses: ScriptedResponse[]) {}

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const response = this.responses[this.index] ?? { text: 'done' };
    this.index += 1;
    if (response.text) yield { type: 'text', delta: response.text };
    for (const call of response.calls ?? []) yield { type: 'tool_call', call };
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

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-int-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
});

afterEach(() => {
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function deps(llm: LLMClient, overrides: Partial<RunDeps> = {}): RunDeps {
  return {
    sessionId,
    prompt: 'go',
    llm,
    store,
    model: 'test-model',
    permissionMode: 'auto',
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    requestApproval: async () => ({ decision: 'allow' }),
    askUser: async () => 'an answer',
    ...overrides,
  };
}

function writeSkill(id: string, body: string): void {
  const dir = path.join(workspace, '.forge', 'skills', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\ndescription: Skill ${id} description\n---\n\n${body}\n`,
    'utf8',
  );
}

function skillCall(id: string, name: string): ProviderToolCall {
  return { id, name: 'skill', arguments: JSON.stringify({ name }) };
}

describe('skills through the agent loop', () => {
  it.skipIf(!procfsAvailable)(
    'passes skills to the system prompt and the skill tool lookup',
    async () => {
      writeSkill('demo-release', 'SKILL_BODY_MARKER run the release checklist.');
      const skills = loadWorkspaceSkills(workspace).skills;
      const llm = new ScriptedLLM([
        { calls: [skillCall('call-1', 'demo-release')] },
        { text: 'done' },
      ]);

      const result = await runAgentLoop(deps(llm, { skills }));

      expect(result.status).toBe('completed');
      const system = llm.requests[0]!.messages[0]!.content;
      expect(system).toContain('# Skills');
      expect(system).toContain('- demo-release: Skill demo-release description');
      expect(system).not.toContain('SKILL_BODY_MARKER');
      expect(llm.requests[0]!.tools.map((tool) => tool.function.name)).toContain('skill');
      const toolMessage = llm.requests[1]!.messages.find((message) => message.role === 'tool');
      expect(toolMessage?.content).toContain('SKILL_BODY_MARKER');
      const toolResult = events.find(
        (event) => event.type === 'tool_result' && event.tool === 'skill',
      );
      expect(toolResult).toMatchObject({ status: 'success' });
    },
  );

  it.skipIf(!procfsAvailable)(
    'redacts configured secrets in skill output through the normal path',
    async () => {
      const secret = 'skill-secret-value-98765';
      writeSkill('guarded-skill', `Use ${secret} carefully.`);
      const skills = loadWorkspaceSkills(workspace).skills;
      const llm = new ScriptedLLM([
        { calls: [skillCall('call-1', 'guarded-skill')] },
        { text: 'done' },
      ]);

      const result = await runAgentLoop(deps(llm, { skills, secrets: [secret] }));

      expect(result.status).toBe('completed');
      const toolResult = events.find(
        (event) => event.type === 'tool_result' && event.tool === 'skill',
      ) as { output?: string } | undefined;
      expect(toolResult?.output).toContain('[redacted]');
      expect(toolResult?.output).not.toContain(secret);
      const toolMessage = llm.requests[1]!.messages.find((message) => message.role === 'tool');
      expect(toolMessage?.content).not.toContain(secret);
      const stored = store.getSession(sessionId)!;
      const storedCalls = stored.messages.flatMap((message) => message.toolCalls);
      expect(storedCalls[0]!.result).not.toContain(secret);
      expect(storedCalls[0]!.result).toContain('[redacted]');
    },
  );

  it('hides the skill tool when a tool filter excludes it', async () => {
    writeSkill('demo-release', 'body');
    const skills = loadWorkspaceSkills(workspace).skills;
    const llm = new ScriptedLLM([{ text: 'done' }]);

    const result = await runAgentLoop(deps(llm, { skills, toolFilter: new Set(['read_file']) }));

    expect(result.status).toBe('completed');
    expect(llm.requests[0]!.tools.map((tool) => tool.function.name)).not.toContain('skill');
    expect(llm.requests[0]!.messages[0]!.content).not.toContain('# Skills');
  });

  it.skipIf(!procfsAvailable)(
    'advertises and allows skills when the filter includes the skill tool',
    async () => {
      writeSkill('demo-release', 'FILTERED_BODY_MARKER included skill body.');
      const skills = loadWorkspaceSkills(workspace).skills;
      const llm = new ScriptedLLM([
        { calls: [skillCall('call-1', 'demo-release')] },
        { text: 'done' },
      ]);

      const result = await runAgentLoop(
        deps(llm, { skills, toolFilter: new Set(['skill', 'read_file']) }),
      );

      expect(result.status).toBe('completed');
      expect(llm.requests[0]!.tools.map((tool) => tool.function.name)).toContain('skill');
      expect(llm.requests[0]!.messages[0]!.content).toContain('# Skills');
      const toolMessage = llm.requests[1]!.messages.find((message) => message.role === 'tool');
      expect(toolMessage?.content).toContain('FILTERED_BODY_MARKER');
    },
  );
});

describe('skills in startSessionRun', () => {
  it.skipIf(!procfsAvailable)(
    'reports skill errors in config_warning and still loads skills in plan mode',
    async () => {
      const badDir = path.join(workspace, '.forge', 'skills', 'bad-skill');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'SKILL.md'), '---\nname: Bad\n---\n\nbody\n', 'utf8');
      writeSkill('plan-skill', 'plan body');
      const llm = new ScriptedLLM([{ text: 'ok' }]);

      const result = await startSessionRun({
        sessionId,
        prompt: 'go',
        permissionMode: 'plan',
        emit: (event) => events.push(event),
        store,
        workspace,
        dataDir: path.join(workspace, '.data'),
        llmFactory: async () => llm,
      });

      expect(result.status).toBe('completed');
      const warning = events.find((event) => event.type === 'config_warning') as
        { messages: string[] } | undefined;
      expect(warning?.messages.join('\n')).toContain('.forge/skills/bad-skill/SKILL.md');
      expect(warning?.messages.join('\n')).toContain('description field is required');
      const system = llm.requests[0]!.messages[0]!.content;
      expect(system).toContain('- plan-skill: Skill plan-skill description');
    },
  );

  it('surfaces traversal budget warnings in plan mode and still completes', async () => {
    writeSkill('wide-plan-skill', 'wide plan body');
    const dir = path.join(workspace, '.forge', 'skills', 'wide-plan-skill');
    for (let index = 0; index < MAX_SKILL_WALK_PER_DIR + 5; index += 1) {
      fs.writeFileSync(path.join(dir, `f${String(index).padStart(3, '0')}.txt`), 'x', 'utf8');
    }
    const llm = new ScriptedLLM([{ text: 'ok' }]);

    const result = await startSessionRun({
      sessionId,
      prompt: 'go',
      permissionMode: 'plan',
      emit: (event) => events.push(event),
      store,
      workspace,
      dataDir: path.join(workspace, '.data'),
      llmFactory: async () => llm,
    });

    expect(result.status).toBe('completed');
    const warning = events.find((event) => event.type === 'config_warning') as
      { messages: string[] } | undefined;
    const system = llm.requests[0]!.messages[0]!.content;
    if (procfsAvailable) {
      expect(warning?.messages.join('\n')).toContain('supporting file traversal exceeded');
      expect(system).toContain('- wide-plan-skill: Skill wide-plan-skill description');
    } else {
      // Fail-closed without procfs: the skill is rejected at read time,
      // so the traversal budget is never reached and nothing is listed.
      expect(warning?.messages.join('\n')).toContain('requires readable /proc/self/fd');
      expect(system).not.toContain('# Skills');
    }
  });

  it('rejects skills with a config warning when procfs is unreadable', async () => {
    writeSkill('no-procfs-skill', 'no procfs body');
    const llm = new ScriptedLLM([{ text: 'ok' }]);
    vi.spyOn(fs, 'readlinkSync').mockImplementation((() => {
      const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }) as typeof fs.readlinkSync);
    let result;
    try {
      result = await startSessionRun({
        sessionId,
        prompt: 'go',
        permissionMode: 'plan',
        emit: (event) => events.push(event),
        store,
        workspace,
        dataDir: path.join(workspace, '.data'),
        llmFactory: async () => llm,
      });
    } finally {
      vi.restoreAllMocks();
    }

    expect(result.status).toBe('completed');
    const warning = events.find((event) => event.type === 'config_warning') as
      { messages: string[] } | undefined;
    expect(warning?.messages.join('\n')).toContain('requires readable /proc/self/fd');
    expect(llm.requests[0]!.messages[0]!.content).not.toContain('# Skills');
    expect(JSON.stringify(events)).not.toContain('no procfs body');
  });
});
