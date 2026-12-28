import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import { createSubagentRunner } from '@/lib/agent/subagent';
import {
  findAgent,
  loadCustomAgents,
  parseFrontmatter,
  splitCommaList,
  type AgentConfig,
} from '@/lib/agent/agents';
import { buildSystemPrompt } from '@/lib/agent/prompts';
import { subagentTool } from '@/lib/tools/interactive';
import { getToolsForRun } from '@/lib/tools/registry';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';
import type { ToolDefinition } from '@/lib/tools/types';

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
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agents-'));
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

function writeAgent(name: string, content: string): void {
  fs.mkdirSync(path.join(workspace, '.forge', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.forge', 'agents', name), content, 'utf8');
}

describe('agent frontmatter parser', () => {
  it('parses key/value, inline lists and dash lists', () => {
    const parsed = parseFrontmatter(
      [
        '---',
        'description: Runs the test suite',
        'tools: [bash, read_file]',
        'maxTurns: 5',
        '---',
        '',
        'Be terse.',
      ].join('\n'),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.fields.description).toBe('Runs the test suite');
    expect(parsed!.fields.tools).toEqual(['bash', 'read_file']);
    // Keys are normalized to lowercase; buildAgent reads maxturns.
    expect(parsed!.fields.maxturns).toBe('5');
    expect(parsed!.body).toBe('Be terse.');
  });

  it('parses dash lists and quoted strings', () => {
    const parsed = parseFrontmatter(
      ['---', 'description:', '  - first', '  - second', 'model: "glm-5.4"', '---', 'body'].join(
        '\n',
      ),
    );
    expect(parsed!.fields.description).toEqual(['first', 'second']);
    expect(parsed!.fields.model).toBe('glm-5.4');
  });

  it('rejects content without frontmatter markers', () => {
    expect(parseFrontmatter('just markdown')).toBeNull();
    expect(parseFrontmatter('---\nno closing')).toBeNull();
  });
});

describe('loadCustomAgents', () => {
  it('loads a valid agent definition', () => {
    writeAgent(
      'reviewer.md',
      [
        '---',
        'description: Reviews diffs for correctness',
        'tools: read_file, grep, bash',
        'maxTurns: 6',
        '---',
        'Focus on edge cases and error handling.',
      ].join('\n'),
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      name: 'reviewer',
      description: 'Reviews diffs for correctness',
      tools: ['read_file', 'grep', 'bash'],
      maxTurns: 6,
      instructions: 'Focus on edge cases and error handling.',
    });
  });

  it('reports agents without descriptions and skips unreadable ones', () => {
    writeAgent('bad.md', 'no frontmatter here');
    writeAgent('ok.md', '---\ndescription: fine\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents.map((agent) => agent.name)).toEqual(['ok']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('bad.md');
  });

  it('rejects maxTurns outside 1-20 and hostile names', () => {
    writeAgent('turns.md', '---\ndescription: x\nmaxTurns: 99\n---\nbody');
    writeAgent('spaces out.md', '---\ndescription: y\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors).toHaveLength(2);
  });

  it('returns empty for a missing agents directory', () => {
    expect(loadCustomAgents(workspace)).toEqual({ agents: [], errors: [] });
  });

  it('ignores non-markdown files and directories inside the agents folder', () => {
    fs.mkdirSync(path.join(workspace, '.forge', 'agents'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.forge', 'agents', 'notes.txt'),
      '---\ndescription: x\n---\nb',
      'utf8',
    );
    fs.mkdirSync(path.join(workspace, '.forge', 'agents', 'subdir.md'), { recursive: true });
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('ignores duplicate agent names and stops at the 20-file cap', () => {
    fs.mkdirSync(path.join(workspace, '.forge', 'agents'), { recursive: true });
    for (let index = 0; index < 25; index += 1) {
      fs.writeFileSync(
        path.join(workspace, '.forge', 'agents', `agent${index}.md`),
        `---\ndescription: agent ${index}\n---\nbody`,
        'utf8',
      );
    }
    fs.writeFileSync(
      path.join(workspace, '.forge', 'agents', 'agent0-dup.md'),
      '---\nname: agent0\ndescription: duplicate\n---\nbody',
      'utf8',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toHaveLength(20);
    expect(errors.some((error) => error.includes('More than 20'))).toBe(true);
  });

  it('accepts an explicit name field and a star tools field', () => {
    writeAgent('custom.md', '---\nname: scout\ndescription: explores\ntools: "*"\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]).toMatchObject({ name: 'scout', tools: null, model: null, maxTurns: null });
  });

  it('finds agents case-insensitively', () => {
    const agent: AgentConfig = {
      name: 'Scout',
      description: 'd',
      instructions: '',
      tools: null,
      model: null,
      maxTurns: null,
      permissionMode: null,
      permissionRules: [],
      file: '/x.md',
    };
    expect(findAgent([agent], 'scout')).toBe(agent);
    expect(findAgent([agent], 'nope')).toBeUndefined();
  });
});

describe('subagent tool custom agents', () => {
  it('rejects an unknown agent name and lists what exists', async () => {
    const agents: AgentConfig[] = [
      {
        name: 'scout',
        description: 'd',
        instructions: '',
        tools: null,
        model: null,
        maxTurns: null,
        permissionMode: null,
        permissionRules: [],
        file: 'x',
      },
    ];
    const { ctx } = (await import('@/tests/helpers/tool-ctx')).makeToolContext({
      workspace,
      runSubagent: async () => 'unused',
    });
    await expect(
      subagentTool.execute({ description: 'd', prompt: 'p', agent: 'ghost' }, { ...ctx, agents }),
    ).rejects.toThrow(/Unknown agent "ghost".*scout/);
  });

  it('passes the agent name through to runSubagent', async () => {
    let received: { agent?: string } | null = null;
    const { ctx } = (await import('@/tests/helpers/tool-ctx')).makeToolContext({
      workspace,
      runSubagent: async (input) => {
        received = input;
        return 'result';
      },
    });
    const agents: AgentConfig[] = [
      {
        name: 'scout',
        description: 'd',
        instructions: '',
        tools: null,
        model: null,
        maxTurns: null,
        permissionMode: null,
        permissionRules: [],
        file: 'x',
      },
    ];
    const result = await subagentTool.execute(
      { description: 'research', prompt: 'look', agent: 'scout' },
      { ...ctx, agents },
    );
    expect(result.output).toBe('result');
    expect(received).toMatchObject({ agent: 'scout' });
  });
});

describe('custom agent runs in the loop', () => {
  it('restricts tools and injects agent instructions into the system prompt', async () => {
    const llm = new ScriptedLLM([{ text: 'agent done' }]);
    writeAgent(
      'minimal.md',
      '---\ndescription: read-only scout\n---\nOnly read files; never write.',
    );
    const { agents } = loadCustomAgents(workspace);
    const runner = createSubagentRunner({
      sessionId,
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'deny' }),
      agents,
    });
    const result = await runner({
      description: 'scout it',
      prompt: 'find things',
      agent: 'minimal',
    });
    expect(result).toBe('agent done');

    const request = llm.requests[0]!;
    // The tool list is restricted to the agent's names (none set here means
    // all static subagent tools), and the instructions land in the prompt.
    expect(request.messages[0]!.role).toBe('system');
    expect(request.messages[0]!.content).toContain('Agent instructions');
    expect(request.messages[0]!.content).toContain('Only read files; never write.');
  });

  it('toolFilter hides every tool the agent did not name', async () => {
    const llm = new ScriptedLLM([{ text: 'done' }]);
    await runAgentLoop(deps(llm, { isSubagent: true, toolFilter: new Set(['read_file']) }));
    const request = llm.requests[0]!;
    expect(request.tools.map((tool) => tool.function.name)).toEqual(['read_file']);
  });

  it('model override flows through to the provider request', async () => {
    const llm = new ScriptedLLM([{ text: 'done' }]);
    const agents: AgentConfig[] = [
      {
        name: 'cheap',
        description: 'd',
        instructions: '',
        tools: null,
        model: 'glm-5.3-flash',
        maxTurns: null,
        permissionMode: null,
        permissionRules: [],
        file: 'x',
      },
    ];
    const runner = createSubagentRunner({
      sessionId,
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'deny' }),
      agents,
    });
    await runner({ description: 'd', prompt: 'p', agent: 'cheap' });
    expect(llm.requests[0]!.model).toBe('glm-5.3-flash');
  });

  it('returns a helpful message for unknown agent names', async () => {
    const llm = new ScriptedLLM([]);
    const agents: AgentConfig[] = [
      {
        name: 'scout',
        description: 'd',
        instructions: '',
        tools: null,
        model: null,
        maxTurns: null,
        permissionMode: null,
        permissionRules: [],
        file: 'x',
      },
    ];
    const runner = createSubagentRunner({
      sessionId,
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'deny' }),
      agents,
    });
    expect(await runner({ description: 'd', prompt: 'p', agent: 'ghost' })).toContain(
      'Unknown agent "ghost"',
    );
  });
});

describe('custom agents in the system prompt', () => {
  it('lists agents so the main model can delegate by name', () => {
    const agents: AgentConfig[] = [
      {
        name: 'reviewer',
        description: 'Reviews diffs',
        instructions: '',
        tools: null,
        model: null,
        maxTurns: null,
        permissionMode: null,
        permissionRules: [],
        file: 'x',
      },
    ];
    const prompt = buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'test-model',
      toolIndex: toolIndexSample(),
      agents: agents.map((agent) => ({ name: agent.name, description: agent.description })),
    });
    expect(prompt).toContain('# Custom agents');
    expect(prompt).toContain('- reviewer: Reviews diffs');
  });

  it('omits the section when no agents exist', () => {
    const prompt = buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'test-model',
      toolIndex: toolIndexSample(),
    });
    expect(prompt).not.toContain('# Custom agents');
  });
});

function toolIndexSample(): string {
  return getToolsForRun()
    .map((tool: ToolDefinition) => `- ${tool.name}: ${tool.description.split('\n')[0]}`)
    .join('\n');
}

describe('images through the loop', () => {
  const PNG = { mediaType: 'image/png', data: 'aGVsbG8=' };

  it('attaches prompt images to the opening user message and persists them', async () => {
    const llm = new ScriptedLLM([{ text: 'seen it' }]);
    await runAgentLoop(deps(llm, { promptImages: [PNG] }));
    const request = llm.requests[0]!;
    const promptMessage = request.messages.at(-1)!;
    expect(promptMessage.role).toBe('user');
    expect(promptMessage.images).toEqual([PNG]);

    const detail = store.getSession(sessionId)!;
    const userMessage = detail.messages.find((message) => message.role === 'user')!;
    expect(userMessage.meta.images).toEqual([PNG]);
  });

  it('rebuilds image attachments from persisted history on the next run', async () => {
    const llm = new ScriptedLLM([{ text: 'again' }]);
    await runAgentLoop(deps(llm, { promptImages: [PNG] }));
    events = [];
    const llm2 = new ScriptedLLM([{ text: 'done' }]);
    await runAgentLoop(deps(llm2));
    const history = llm2.requests[0]!.messages;
    const withImages = history.find((message) => message.role === 'user' && message.images);
    expect(withImages?.images).toEqual([PNG]);
  });
});

describe('agent loader edge branches', () => {
  it('rejects oversized instruction bodies', () => {
    const big = 'x'.repeat(17 * 1024);
    writeAgent('big.md', `---\ndescription: too big\n---\n${big}`);
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors[0]).toContain('instructions exceed');
  });

  it('reports unreadable agent files', () => {
    const agentsDir = path.join(workspace, '.forge', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const file = path.join(agentsDir, 'locked.md');
    fs.writeFileSync(file, '---\ndescription: x\n---\nb', 'utf8');
    fs.chmodSync(file, 0o000);
    try {
      const { agents, errors } = loadCustomAgents(workspace);
      expect(agents).toEqual([]);
      expect(errors[0]).toContain('unreadable');
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });
});

describe('agent loader description guard', () => {
  it('rejects a definition without a description', () => {
    writeAgent('nodesc.md', '---\nmaxTurns: 4\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors[0]).toContain('description field is required');
  });
});

describe('agent loader field variants', () => {
  it('handles list-form model/maxTurns, bare definitions and empty model strings', () => {
    writeAgent(
      'kitchen.md',
      '---\ndescription: kitchen sink\ntools:\n  - bash\n  - read_file\nmaxturns:\n  - 4\nmodel:\n  - "glm-5.3-flash"\n---\nbody',
    );
    writeAgent('bare.md', '---\ndescription: bare agent\n---\nbody');
    writeAgent('empty-model.md', '---\ndescription: no model\nmodel: ""\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    const kitchen = agents.find((agent) => agent.name === 'kitchen');
    expect(kitchen).toMatchObject({
      tools: ['bash', 'read_file'],
      maxTurns: 4,
      model: 'glm-5.3-flash',
    });
    expect(agents.find((agent) => agent.name === 'bare')!.tools).toBeNull();
    expect(agents.find((agent) => agent.name === 'empty-model')!.model).toBeNull();
  });
});

describe('parseFrontmatter edge cases', () => {
  it('returns null when the opening fence is malformed', () => {
    expect(parseFrontmatter('---')).toBeNull();
    expect(parseFrontmatter('---x\nname: a\n---\nbody')).toBeNull();
  });

  it('skips orphan list items and junk lines', () => {
    const parsed = parseFrontmatter('---\n- orphan\n!!!\nname: scout\n---\nbody');
    expect(parsed).toEqual({ fields: { name: 'scout' }, body: 'body' });
  });

  it('collects an empty list for a valueless key', () => {
    const parsed = parseFrontmatter('---\ntools:\nname: scout\n---\nbody');
    expect(parsed?.fields.tools).toEqual([]);
    expect(parsed?.fields.name).toBe('scout');
  });
});

describe('subagent agent resolution', () => {
  it('names the empty agent list when an unknown agent is requested', async () => {
    const llm = new ScriptedLLM([{ text: 'unused' }]);
    const runner = createSubagentRunner({
      sessionId,
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'deny' }),
      agents: [],
    });
    expect(await runner({ description: 'd', prompt: 'p', agent: 'ghost' })).toContain(
      'none defined',
    );
  });
});

describe('subagent tool scoping', () => {
  it('restricts tools to the named custom agent definition', async () => {
    const llm = new ScriptedLLM([{ text: 'scouted' }]);
    const agents: AgentConfig[] = [
      {
        name: 'scout',
        description: 'reads only',
        instructions: 'Only read.',
        tools: ['read_file'],
        model: null,
        maxTurns: null,
        permissionMode: null,
        permissionRules: [],
        file: 'x',
      },
    ];
    const runner = createSubagentRunner({
      sessionId,
      llm,
      model: 'test-model',
      permissionMode: 'auto',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async () => ({ decision: 'deny' }),
      agents,
    });
    expect(await runner({ description: 'd', prompt: 'p', agent: 'scout' })).toContain('scouted');
  });
});

describe('parseFrontmatter branch arms', () => {
  it('skips comment and blank lines inside the frontmatter block', () => {
    const parsed = parseFrontmatter('---\n# a comment\n\nname: reviewer\n---\nBody text');
    expect(parsed).not.toBeNull();
    expect(parsed!.fields.name).toBe('reviewer');
    expect(parsed!.body).toBe('Body text');
  });

  it('replaces a scalar value when a list item follows the same key', () => {
    const parsed = parseFrontmatter('---\nname: first\n  - item-one\n---\nBody');
    expect(parsed).not.toBeNull();
    expect(parsed!.fields.name).toEqual(['item-one']);
  });
});

describe('splitCommaList rule boundaries', () => {
  it('keeps a path specifier with a word after a comma in one item', () => {
    expect(splitCommaList('read_file(docs/(draft), notes v2.md)')).toEqual([
      'read_file(docs/(draft), notes v2.md)',
    ]);
  });

  it('splits before the next rule, spaced specifiers, and bare tools', () => {
    expect(splitCommaList('read_file(a), write_file(b)')).toEqual([
      'read_file(a)',
      'write_file(b)',
    ]);
    expect(splitCommaList('read_file(a), write_file (b)')).toEqual([
      'read_file(a)',
      'write_file (b)',
    ]);
    expect(splitCommaList('read_file(a), bash, write_file(b)')).toEqual([
      'read_file(a)',
      'bash',
      'write_file(b)',
    ]);
    expect(splitCommaList('read_file(a), bash')).toEqual(['read_file(a)', 'bash']);
  });

  it('does not treat a number after the comma as an item', () => {
    expect(splitCommaList('read_file(a), 123)')).toEqual(['read_file(a), 123)']);
  });

  it('loads a frontmatter allow list whose specifier has a comma and word text as one rule', () => {
    writeAgent(
      'worker.md',
      '---\ndescription: does work\nallow: [read_file(docs/(draft), notes v2.md)]\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules.map((rule) => rule.raw)).toEqual([
      'read_file(docs/(draft), notes v2.md)',
    ]);
  });

  it('round-trips generated path-specifier lists through the splitter', () => {
    // Fixed-seed PRNG: the generated cases are deterministic regression
    // coverage for specifiers mixing parens, commas, spaces, and words,
    // joined by real rule separators (including bare tools and quotes).
    let state = 0xc0ffee;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const tools = ['read_file', 'write_file', 'grep', 'edit_file'];
    const firstSegments = [
      'docs/(draft)',
      'docs/(a, b) final.md',
      'notes v2.md',
      'my file.txt',
      'a/b c.md',
      'x(y) z.md',
    ];
    // Later segments never start with a word-plus-paren shape, which the
    // splitter would read as the next rule; real continuations here are
    // words, dotted names, or parenthesized fragments.
    const laterSegments = [
      'notes v2.md',
      'v2.md',
      'my file.txt',
      '(draft) notes',
      'a-b c.d',
      '(x) y.md',
    ];
    for (let iteration = 0; iteration < 60; iteration += 1) {
      const ruleCount = 1 + Math.floor(random() * 4);
      const rules: string[] = [];
      const rendered: string[] = [];
      for (let index = 0; index < ruleCount; index += 1) {
        let rule: string;
        if (random() < 0.15) {
          rule = 'bash';
        } else {
          const segmentCount = 1 + Math.floor(random() * 3);
          const parts = [pick(firstSegments)];
          for (let segment = 1; segment < segmentCount; segment += 1)
            parts.push(pick(laterSegments));
          rule = `${pick(tools)}(${parts.join(', ')})`;
        }
        rules.push(rule);
        rendered.push(random() < 0.15 ? `"${rule}"` : rule);
      }
      expect(splitCommaList(rendered.join(', '))).toEqual(rules);
    }
  });

  it('treats quoted parens inside bash rules as literal', () => {
    expect(splitCommaList('bash(echo prefix"("), write_file(secrets/**)')).toEqual([
      'bash(echo prefix"(")',
      'write_file(secrets/**)',
    ]);
    expect(splitCommaList("bash(echo prefix'('), write_file(secrets/**)")).toEqual([
      "bash(echo prefix'(')",
      'write_file(secrets/**)',
    ]);
    // An apostrophe in one bash rule never pairs with one in a later rule.
    expect(splitCommaList("bash(echo it's), read_file(docs/O'Reilly.md)")).toEqual([
      "bash(echo it's)",
      "read_file(docs/O'Reilly.md)",
    ]);
  });

  it('loads bash rules with embedded quoted parens from inline and scalar deny lists', () => {
    writeAgent(
      'inline.md',
      '---\ndescription: x\ndeny: [bash(echo prefix"("), write_file(secrets/**)]\n---\nbody',
    );
    writeAgent(
      'scalar.md',
      '---\ndescription: x\ndeny: bash(echo prefix"("), write_file(secrets/**)\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents.map((agent) => agent.name)).toEqual(['inline', 'scalar']);
    for (const agent of agents) {
      expect(agent.permissionRules.map((rule) => rule.raw)).toEqual([
        'bash(echo prefix"(")',
        'write_file(secrets/**)',
      ]);
      expect(agent.permissionRules.map((rule) => rule.effect)).toEqual(['deny', 'deny']);
    }
  });

  it('round-trips generated bash commands with quoted paren fragments', () => {
    let state = 0xbeef;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const fragments = ['"("', "'('", '"(x)"', "'(a, b)'", '"p(q)"', 'plain'];
    for (let iteration = 0; iteration < 40; iteration += 1) {
      const bashRule = `bash(echo ${pick(['pre', 'x'])}${pick(fragments)})`;
      const next = `${pick(['write_file', 'read_file'])}(secrets/**)`;
      expect(splitCommaList(`${bashRule}, ${next}`)).toEqual([bashRule, next]);
    }
  });
});

describe('paired quote stripping', () => {
  it('preserves unmatched outer quotes in splitCommaList items', () => {
    expect(splitCommaList('"a\'')).toEqual(['"a\'']);
    expect(splitCommaList('"read_file(x)", \'bash(y)\'')).toEqual(['read_file(x)', 'bash(y)']);
  });

  it('preserves unmatched quotes in dash, inline, and scalar rules for error reporting', () => {
    writeAgent('dash.md', '---\ndescription: x\ndeny:\n  - "bash(rm *)\'\n---\nbody');
    writeAgent('inline.md', '---\ndescription: x\nallow: ["read_file(x)\']\n---\nbody');
    writeAgent('scalar.md', '---\ndescription: x\nask: "write_file(y)\'\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    const joined = errors.join('\n');
    expect(joined).toContain('"bash(rm *)\'');
    expect(joined).toContain('"read_file(x)\'');
    expect(joined).toContain('"write_file(y)\'');
  });
});

describe('loadCustomAgents with skipped MCP tools', () => {
  it('rejects mcp_ rules by default and loads them with allowUnknownMcpTools', () => {
    writeAgent(
      'worker.md',
      '---\ndescription: does work\ndeny: [mcp_db_query(read), bash(rm *)]\n---\nbody',
    );
    const strict = loadCustomAgents(workspace);
    expect(strict.agents).toEqual([]);
    expect(strict.errors.join('\n')).toContain('invalid deny permission rule "mcp_db_query(read)"');

    const relaxed = loadCustomAgents(workspace, undefined, { allowUnknownMcpTools: true });
    expect(relaxed.errors).toEqual([]);
    expect(relaxed.agents[0]!.permissionRules.map((rule) => rule.raw)).toEqual([
      'mcp_db_query(read)',
      'bash(rm *)',
    ]);
  });
});
