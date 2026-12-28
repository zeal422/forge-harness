import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadCustomAgents,
  splitCommaList,
  MAX_AGENT_PERMISSION_LIST_CHARS,
  type AgentConfig,
} from '@/lib/agent/agents';
import { evaluatePermission, ruleFromConfig } from '@/lib/agent/permissions';
import { createSubagentRunner } from '@/lib/agent/subagent';
import type { FetchImpl } from '@/lib/agent/hooks';
import { runAgentLoop } from '@/lib/agent/loop';
import { HarnessStore } from '@/lib/db';
import type { ApprovalRequest, PermissionMode } from '@/lib/types';
import type { LLMChunk, LLMClient, LLMRequest, ProviderToolCall } from '@/lib/agent/types';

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

function call(id: string, name: string, args: Record<string, unknown>): ProviderToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-perms-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeAgent(name: string, content: string): void {
  fs.mkdirSync(path.join(workspace, '.forge', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.forge', 'agents', name), content, 'utf8');
}

describe('splitCommaList', () => {
  it('keeps commas inside parentheses and quotes in one item', () => {
    expect(splitCommaList('bash(echo a, b), write_file(docs/**)')).toEqual([
      'bash(echo a, b)',
      'write_file(docs/**)',
    ]);
    expect(splitCommaList('bash(echo "a, b"), read_file(x)')).toEqual([
      'bash(echo "a, b")',
      'read_file(x)',
    ]);
    // Literal parentheses in path specifiers are ordinary characters for
    // non-bash rules: an unmatched open still ends at the rule's close.
    expect(splitCommaList('read_file(docs/foo(.md), read_file(secrets/**)')).toEqual([
      'read_file(docs/foo(.md)',
      'read_file(secrets/**)',
    ]);
    // A comma right after a literal close inside a path is not a separator
    // unless the next text starts another item.
    expect(splitCommaList('read_file(docs/foo),bar.md), read_file(x)')).toEqual([
      'read_file(docs/foo),bar.md)',
      'read_file(x)',
    ]);
    // A quoted next item still counts as the start of another rule, and a
    // single-quoted complete rule is recognized after unquoting.
    expect(splitCommaList('read_file(docs/foo(.md), "read_file(secrets/**)"')).toEqual([
      'read_file(docs/foo(.md)',
      'read_file(secrets/**)',
    ]);
    expect(splitCommaList("'read_file(docs/foo(.md)', read_file(x)")).toEqual([
      'read_file(docs/foo(.md)',
      'read_file(x)',
    ]);
    // A comma after a complete non-bash rule whose next text cannot start
    // an item (a digit) is literal, keeping one item.
    expect(splitCommaList('read_file(docs/foo(.md), 123)')).toEqual([
      'read_file(docs/foo(.md), 123)',
    ]);
    // Bash rules keep balanced-paren grouping, nested parens included.
    expect(splitCommaList('bash(echo (a), echo b), read_file(x)')).toEqual([
      'bash(echo (a), echo b)',
      'read_file(x)',
    ]);
    // Literal brackets in path specifiers never guard commas: an
    // unmatched [ still ends at the rule's closing paren.
    expect(splitCommaList('read_file(docs/foo[bar.md), bash(echo a, b)')).toEqual([
      'read_file(docs/foo[bar.md)',
      'bash(echo a, b)',
    ]);
    expect(splitCommaList('read_file(docs/foo[id].md), read_file(secrets/**)')).toEqual([
      'read_file(docs/foo[id].md)',
      'read_file(secrets/**)',
    ]);
    // A quote at the very start of the list opens normally.
    expect(splitCommaList('"a, b", read_file(x)')).toEqual(['a, b', 'read_file(x)']);
    // An apostrophe inside a plain path specifier is literal, not a quote.
    expect(splitCommaList("read_file(docs/O'Reilly.md), read_file(secrets/**)")).toEqual([
      "read_file(docs/O'Reilly.md)",
      'read_file(secrets/**)',
    ]);
    // Single-quoted bash specifiers still group their commas.
    expect(splitCommaList("bash(echo 'a, b'), read_file(x)")).toEqual([
      "bash(echo 'a, b')",
      'read_file(x)',
    ]);
    // An escaped quote does not end the quoted span.
    expect(splitCommaList('bash(echo "a\\"b, c"), read_file(x)')).toEqual([
      'bash(echo "a\\"b, c")',
      'read_file(x)',
    ]);
  });
});

describe('loadCustomAgents permission frontmatter', () => {
  it('loads permissionMode and dash rule lists', () => {
    writeAgent(
      'worker.md',
      [
        '---',
        'description: does work',
        'permissionMode: plan',
        'allow:',
        '  - read_file(docs/**)',
        'ask:',
        '  - bash(deploy *)',
        'deny:',
        '  - bash(rm *)',
        '---',
        'body',
      ].join('\n'),
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionMode).toBe('plan');
    expect(agents[0]!.permissionRules.map((rule) => `${rule.effect}:${rule.raw}`)).toEqual([
      'allow:read_file(docs/**)',
      'ask:bash(deploy *)',
      'deny:bash(rm *)',
    ]);
  });

  it('accepts the permission-mode alias and inline lists with commas in parentheses', () => {
    writeAgent(
      'worker.md',
      '---\ndescription: does work\npermission-mode: default\nallow: [bash(echo a, b), read_file(x)]\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionMode).toBe('default');
    expect(agents[0]!.permissionRules.map((rule) => rule.raw)).toEqual([
      'bash(echo a, b)',
      'read_file(x)',
    ]);
  });

  it('accepts a scalar rule string as a single rule', () => {
    writeAgent('worker.md', '---\ndescription: does work\nask: bash(echo a, b)\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules).toEqual([
      { tool: 'bash', specifier: 'echo a, b', effect: 'ask', raw: 'bash(echo a, b)' },
    ]);
  });

  it('accepts permissionMode in dash-list form', () => {
    writeAgent('worker.md', '---\ndescription: does work\npermissionMode:\n  - plan\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionMode).toBe('plan');
  });

  it('loads an inline allow list containing an apostrophe path as two rules', () => {
    writeAgent(
      'worker.md',
      "---\ndescription: does work\nallow: [read_file(docs/O'Reilly.md), read_file(secrets/**)]\n---\nbody",
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules.map((rule) => rule.specifier)).toEqual([
      "docs/O'Reilly.md",
      'secrets/**',
    ]);
  });

  it('parses literal brackets in rule paths for allow, ask, and deny alike', () => {
    writeAgent(
      'worker.md',
      [
        '---',
        'description: does work',
        'allow: [read_file(docs/foo[bar.md), bash(echo a, b)]',
        'ask: [read_file(docs/foo[bar.md), bash(echo a, b)]',
        'deny: [read_file(docs/foo[bar.md), bash(echo a, b)]',
        '---',
        'body',
      ].join('\n'),
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules.map((rule) => `${rule.effect}:${rule.raw}`)).toEqual([
      'allow:read_file(docs/foo[bar.md)',
      'allow:bash(echo a, b)',
      'ask:read_file(docs/foo[bar.md)',
      'ask:bash(echo a, b)',
      'deny:read_file(docs/foo[bar.md)',
      'deny:bash(echo a, b)',
    ]);
  });

  it('preserves inline and dash list elements as single rules', () => {
    writeAgent(
      'inline.md',
      '---\ndescription: does work\nallow: [bash(echo a, b), read_file(x)]\n---\nbody',
    );
    writeAgent(
      'dash.md',
      '---\ndescription: does work\nask:\n  - bash(echo a, b)\n  - read_file(x)\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents.map((agent) => agent.name)).toEqual(['dash', 'inline']);
    for (const agent of agents) {
      expect(agent.permissionRules.map((rule) => rule.raw)).toEqual([
        'bash(echo a, b)',
        'read_file(x)',
      ]);
    }
  });

  it('does not re-split a dash-list element that contains a top-level comma', () => {
    // Array elements are already individual rules: re-splitting this item
    // would turn one preserved element into two different rules.
    writeAgent(
      'worker.md',
      '---\ndescription: does work\ndeny:\n  - read_file(a), read_file(b)\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules).toHaveLength(1);
    expect(agents[0]!.permissionRules[0]).toMatchObject({
      effect: 'deny',
      raw: 'read_file(a), read_file(b)',
      specifier: 'a), read_file(b',
    });
  });

  it('still comma-splits a scalar rule list value', () => {
    writeAgent(
      'worker.md',
      '---\ndescription: does work\nallow: read_file(a), read_file(b)\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules.map((rule) => rule.raw)).toEqual([
      'read_file(a)',
      'read_file(b)',
    ]);
  });

  it('parses literal parentheses in path rules from scalar and inline lists', () => {
    writeAgent(
      'scalar.md',
      '---\ndescription: does work\nallow: read_file(docs/foo(.md), read_file(secrets/**)\n---\nbody',
    );
    writeAgent(
      'inline.md',
      '---\ndescription: does work\nask: [write_file(docs/foo),bar.md), write_file(x)]\ndeny: [edit_file(docs/a(b).md), edit_file(y)]\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    const byName = new Map(agents.map((agent) => [agent.name, agent]));
    expect(byName.get('scalar')!.permissionRules.map((rule) => rule.raw)).toEqual([
      'read_file(docs/foo(.md)',
      'read_file(secrets/**)',
    ]);
    expect(
      byName.get('inline')!.permissionRules.map((rule) => `${rule.effect}:${rule.specifier}`),
    ).toEqual(['ask:docs/foo),bar.md', 'ask:x', 'deny:docs/a(b).md', 'deny:y']);
  });

  it('splits a deny list around a quoted bare tool name', () => {
    writeAgent(
      'scalar.md',
      '---\ndescription: does work\ndeny: read_file(secrets/**), "write_file", bash(rm *)\n---\nbody',
    );
    writeAgent(
      'inline.md',
      '---\ndescription: does work\ndeny: [read_file(secrets/**), "write_file", bash(rm *)]\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents).toHaveLength(2);
    for (const agent of agents) {
      expect(agent.permissionRules.map((rule) => rule.raw)).toEqual([
        'read_file(secrets/**)',
        'write_file',
        'bash(rm *)',
      ]);
      // All three rules actually deny.
      expect(
        evaluatePermission({
          tool: 'write_file',
          risk: 'write',
          mode: 'auto',
          specifier: 'docs/x.md',
          rules: agent.permissionRules,
        }).decision,
      ).toBe('deny');
      expect(
        evaluatePermission({
          tool: 'bash',
          risk: 'execute',
          mode: 'auto',
          specifier: 'rm -rf build',
          rules: agent.permissionRules,
        }).decision,
      ).toBe('deny');
      expect(
        evaluatePermission({
          tool: 'read_file',
          risk: 'read',
          mode: 'auto',
          specifier: 'secrets/key.md',
          rules: agent.permissionRules,
        }).decision,
      ).toBe('deny');
    }
  });

  it('keeps a quoted scalar permission rule with a top-level comma as one rule', () => {
    writeAgent(
      'worker.md',
      [
        '---',
        'description: does work',
        'allow: "read_file(a), read_file(b)"',
        "ask: 'write_file(a), write_file(b)'",
        'deny: "bash(echo \'x, y\')"',
        '---',
        'body',
      ].join('\n'),
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules.map((rule) => `${rule.effect}:${rule.raw}`)).toEqual([
      'allow:read_file(a), read_file(b)',
      'ask:write_file(a), write_file(b)',
      "deny:bash(echo 'x, y')",
    ]);
  });

  it('loads a valid 100-rule permission list at the size cap boundary', () => {
    const rules = Array.from(
      { length: 99 },
      (_, index) => `bash(${String(index).padStart(3, '0')}${'x'.repeat(287)})`,
    );
    rules.push('bash(echo a, b)');
    writeAgent('worker.md', `---\ndescription: does work\nallow: [${rules.join(', ')}]\n---\nbody`);
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules).toHaveLength(100);
    expect(agents[0]!.permissionRules[99]!.raw).toBe('bash(echo a, b)');
  });

  it('rejects oversized scalar and inline permission lists without dumping them', () => {
    const huge = Array.from(
      { length: 200 },
      (_, index) => `read_file(f${index}${'x'.repeat(180)})`,
    ).join(', ');
    expect(huge.length).toBeGreaterThan(MAX_AGENT_PERMISSION_LIST_CHARS);
    writeAgent('scalar.md', `---\ndescription: does work\nallow: ${huge}\n---\nbody`);
    writeAgent(
      'inline.md',
      `---\ndescription: does work\ndeny: [${'bash(x), '.repeat(6000)}bash(y)]\n---\nbody`,
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors).toHaveLength(2);
    for (const error of errors) {
      expect(error).toContain('permission list exceeds');
      expect(error.length).toBeLessThan(300);
      expect(error).not.toContain('xxxx');
    }
  });

  it('parses escaped parentheses in a bash rule without swallowing the next rule', () => {
    writeAgent(
      'worker.md',
      '---\ndescription: does work\ndeny: bash(echo \\(), write_file(secrets/**)\n---\nbody',
    );
    const { agents, errors } = loadCustomAgents(workspace);
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules.map((rule) => rule.raw)).toEqual([
      'bash(echo \\()',
      'write_file(secrets/**)',
    ]);
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'execute',
        mode: 'auto',
        specifier: 'echo \\(',
        rules: agents[0]!.permissionRules,
      }).decision,
    ).toBe('deny');
    expect(
      evaluatePermission({
        tool: 'write_file',
        risk: 'write',
        mode: 'auto',
        specifier: 'secrets/key.md',
        rules: agents[0]!.permissionRules,
      }).decision,
    ).toBe('deny');
  });

  it('leaves permission fields empty when undeclared', () => {
    writeAgent('worker.md', '---\ndescription: does work\n---\nbody');
    const { agents } = loadCustomAgents(workspace);
    expect(agents[0]!.permissionMode).toBeNull();
    expect(agents[0]!.permissionRules).toEqual([]);
  });

  it('skips the agent file with a config error for an invalid permissionMode', () => {
    writeAgent('worker.md', '---\ndescription: does work\npermissionMode: yolo\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors.join('\n')).toContain('permissionMode must be one of auto, default, plan');
  });

  it('skips the agent file for unknown-tool and malformed rules', () => {
    writeAgent('a.md', '---\ndescription: does work\nallow: [bogus_tool(x)]\n---\nbody');
    writeAgent('b.md', '---\ndescription: does work\ndeny: [bash(ls *]\n---\nbody');
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors.join('\n')).toContain('invalid allow permission rule "bogus_tool(x)"');
    expect(errors.join('\n')).toContain('invalid deny permission rule');
  });

  it('skips the agent file when a rule list exceeds 100 rules or one rule exceeds 300 chars', () => {
    const many = Array.from({ length: 101 }, (_, index) => `read_file(f${index})`).join(', ');
    writeAgent('a.md', `---\ndescription: does work\nallow: [${many}]\n---\nbody`);
    writeAgent('b.md', `---\ndescription: does work\nask: [bash(${'x'.repeat(310)})]\n---\nbody`);
    const { agents, errors } = loadCustomAgents(workspace);
    expect(agents).toEqual([]);
    expect(errors.join('\n')).toContain('more than 100 rules');
    expect(errors.join('\n')).toContain('invalid ask permission rule');
  });

  it('validates rules against dynamic MCP tool names when provided', () => {
    writeAgent('worker.md', '---\ndescription: does work\nallow: [mcp_demo_thing(x)]\n---\nbody');
    expect(loadCustomAgents(workspace).agents).toEqual([]);
    const { agents, errors } = loadCustomAgents(workspace, new Set(['mcp_demo_thing']));
    expect(errors).toEqual([]);
    expect(agents[0]!.permissionRules[0]!.tool).toBe('mcp_demo_thing');
  });
});

describe('custom agent permission application in subagent runs', () => {
  function agentWith(overrides: Partial<AgentConfig> & { name: string }): AgentConfig {
    return {
      description: 'd',
      instructions: '',
      tools: null,
      model: null,
      maxTurns: null,
      permissionMode: null,
      permissionRules: [],
      file: 'x',
      ...overrides,
    };
  }

  function runnerFor(
    llm: LLMClient,
    agent: AgentConfig,
    overrides: {
      permissionMode?: PermissionMode;
      workspaceTrusted?: boolean;
      parentRules?: ReturnType<typeof ruleFromConfig>[];
      approvals?: ApprovalRequest[];
    } = {},
  ) {
    const approvals = overrides.approvals ?? [];
    const runner = createSubagentRunner({
      sessionId: 's1',
      llm,
      model: 'test-model',
      permissionMode: overrides.permissionMode ?? 'auto',
      workspace,
      dataDir: path.join(workspace, '.data'),
      signal: new AbortController().signal,
      emit: () => undefined,
      requestApproval: async (request: ApprovalRequest) => {
        approvals.push(request);
        return { decision: 'deny' };
      },
      permissionRules: (overrides.parentRules ?? []).filter((rule) => rule !== null) as never[],
      workspaceTrusted: overrides.workspaceTrusted,
      agents: [agent],
    });
    return { runner, approvals };
  }

  it('clamps a plan agent under an auto parent so writes are denied', async () => {
    const llm = new ScriptedLLM([
      { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
      { text: 'done' },
    ]);
    const { runner } = runnerFor(llm, agentWith({ name: 'planner', permissionMode: 'plan' }));
    await runner({ description: 'd', prompt: 'p', agent: 'planner' });
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
    expect(JSON.stringify(llm.requests[1]!.messages)).toContain('Plan mode is read-only');
  });

  it('never widens a plan parent with an auto agent', async () => {
    const llm = new ScriptedLLM([
      { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
      { text: 'done' },
    ]);
    const { runner } = runnerFor(llm, agentWith({ name: 'fast', permissionMode: 'auto' }), {
      permissionMode: 'plan',
    });
    await runner({ description: 'd', prompt: 'p', agent: 'fast' });
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
    expect(JSON.stringify(llm.requests[1]!.messages)).toContain('Plan mode is read-only');
  });

  it('an agent tools list restricts availability without granting permission', async () => {
    for (const workspaceTrusted of [true, false]) {
      const llm = new ScriptedLLM([
        { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
        { text: 'done' },
      ]);
      const agent = agentWith({ name: 'writer', tools: ['write_file'], permissionMode: 'default' });
      const { runner, approvals } = runnerFor(llm, agent, {
        permissionMode: 'auto',
        workspaceTrusted,
      });
      await runner({ description: 'd', prompt: 'p', agent: 'writer' });
      // Default-mode agent under an auto parent narrows to default, and the
      // tools list alone must not satisfy that approval.
      expect(approvals).toHaveLength(1);
      expect(approvals[0]!.tool).toBe('write_file');
      expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
      // Availability is still restricted to the named tools.
      expect(llm.requests[0]!.tools.map((tool) => tool.function.name)).toEqual(['write_file']);
    }
  });

  it('agent ask rules force approval under an auto parent', async () => {
    const llm = new ScriptedLLM([
      { calls: [call('b1', 'bash', { command: 'echo hi' })] },
      { text: 'done' },
    ]);
    const { runner, approvals } = runnerFor(
      llm,
      agentWith({ name: 'asker', permissionRules: [ruleFromConfig('bash(echo *)', 'ask')!] }),
    );
    await runner({ description: 'd', prompt: 'p', agent: 'asker' });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.reason).toContain('bash(echo *)');
  });

  it('agent allow rules satisfy a default-mode parent without approval', async () => {
    const llm = new ScriptedLLM([
      { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
      { text: 'done' },
    ]);
    const { runner, approvals } = runnerFor(
      llm,
      agentWith({
        name: 'writer',
        permissionRules: [ruleFromConfig('write_file(docs/**)', 'allow')!],
      }),
      { permissionMode: 'default', workspaceTrusted: true },
    );
    await runner({ description: 'd', prompt: 'p', agent: 'writer' });
    expect(approvals).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, 'docs', 'x.md'), 'utf8')).toBe('hi');
  });

  it('a parent ask rule beats an agent allow for the same call', async () => {
    const llm = new ScriptedLLM([
      { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
      { text: 'done' },
    ]);
    const { runner, approvals } = runnerFor(
      llm,
      agentWith({
        name: 'writer',
        permissionRules: [ruleFromConfig('write_file(docs/**)', 'allow')!],
      }),
      {
        permissionMode: 'default',
        parentRules: [ruleFromConfig('write_file(docs/**)', 'ask')],
      },
    );
    await runner({ description: 'd', prompt: 'p', agent: 'writer' });
    expect(approvals).toHaveLength(1);
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
  });

  it('in an untrusted workspace agent allows stop applying but agent deny still does', async () => {
    const llm = new ScriptedLLM([
      { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
      { text: 'done' },
    ]);
    const { runner, approvals } = runnerFor(
      llm,
      agentWith({
        name: 'writer',
        permissionRules: [
          ruleFromConfig('write_file(docs/**)', 'allow')!,
          ruleFromConfig('write_file(docs/x.md)', 'deny')!,
        ],
      }),
      { permissionMode: 'default', workspaceTrusted: false },
    );
    await runner({ description: 'd', prompt: 'p', agent: 'writer' });
    // Deny wins outright; no approval prompt is even offered.
    expect(approvals).toEqual([]);
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
    expect(JSON.stringify(llm.requests[1]!.messages)).toContain('Blocked by permission rule');
  });

  describe('plan-narrowed agent hook suppression', () => {
    const hooks = {
      preToolUse: ['https://hooks.example/pre'],
      postToolUse: ['https://hooks.example/post'],
      runEnd: ['https://hooks.example/end'],
    };

    function stubHookFetch(): { calls: string[]; fetchImpl: FetchImpl } {
      const calls: string[] = [];
      const fetchImpl: FetchImpl = async (input) => {
        calls.push(String(input));
        return new Response('{}', { status: 200 });
      };
      return { calls, fetchImpl };
    }

    it('fires no hooks for a plan-narrowed agent under a default parent', async () => {
      fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed', 'utf8');
      const { calls, fetchImpl } = stubHookFetch();
      const llm = new ScriptedLLM([
        { calls: [call('r1', 'read_file', { path: 'seed.txt' })] },
        { text: 'done' },
      ]);
      const base = createSubagentRunner({
        sessionId: 's1',
        llm,
        model: 'test-model',
        permissionMode: 'default',
        workspace,
        dataDir: workspace,
        signal: new AbortController().signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'deny' }),
        hooks,
        hookFetch: fetchImpl,
        agents: [agentWith({ name: 'planner', permissionMode: 'plan' })],
      });
      await base({ description: 'd', prompt: 'p', agent: 'planner' });
      vi.unstubAllGlobals();
      expect(calls).toEqual([]);
    });

    it('fires all three hooks for a non-plan agent under an auto parent', async () => {
      fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed', 'utf8');
      const { calls, fetchImpl } = stubHookFetch();
      const llm = new ScriptedLLM([
        { calls: [call('r1', 'read_file', { path: 'seed.txt' })] },
        { text: 'done' },
      ]);
      const runner = createSubagentRunner({
        sessionId: 's1',
        llm,
        model: 'test-model',
        permissionMode: 'auto',
        workspace,
        dataDir: workspace,
        signal: new AbortController().signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'deny' }),
        workspaceTrusted: true,
        hooks,
        hookFetch: fetchImpl,
        agents: [agentWith({ name: 'worker' })],
      });
      await runner({ description: 'd', prompt: 'p', agent: 'worker' });
      vi.unstubAllGlobals();
      expect(calls.sort()).toEqual([
        'https://hooks.example/end',
        'https://hooks.example/post',
        'https://hooks.example/pre',
      ]);
    });

    it('fires no hooks for a direct runner in an untrusted workspace', async () => {
      fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed', 'utf8');
      const { calls, fetchImpl } = stubHookFetch();
      const llm = new ScriptedLLM([
        { calls: [call('r1', 'read_file', { path: 'seed.txt' })] },
        { text: 'done' },
      ]);
      const runner = createSubagentRunner({
        sessionId: 's1',
        llm,
        model: 'test-model',
        permissionMode: 'auto',
        workspace,
        dataDir: workspace,
        signal: new AbortController().signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'deny' }),
        hooks,
        hookFetch: fetchImpl,
        workspaceTrusted: false,
        agents: [agentWith({ name: 'worker' })],
      });
      await runner({ description: 'd', prompt: 'p', agent: 'worker' });
      vi.unstubAllGlobals();
      expect(calls).toEqual([]);
    });

    it('direct runAgentLoop in plan mode fires no hooks', async () => {
      fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed', 'utf8');
      const { calls, fetchImpl } = stubHookFetch();
      const store = new HarnessStore(':memory:');
      try {
        const llm = new ScriptedLLM([
          { calls: [call('r1', 'read_file', { path: 'seed.txt' })] },
          { text: 'done' },
        ]);
        const result = await runAgentLoop({
          sessionId: store.createSession({ model: 'test-model' }).id,
          prompt: 'go',
          llm,
          store,
          model: 'test-model',
          permissionMode: 'plan',
          workspace,
          dataDir: workspace,
          signal: new AbortController().signal,
          emit: () => undefined,
          requestApproval: async () => ({ decision: 'deny' }),
          askUser: async () => '',
          hooks,
          hookFetch: fetchImpl,
        });
        expect(result.status).toBe('completed');
      } finally {
        store.close();
        vi.unstubAllGlobals();
      }
      expect(calls).toEqual([]);
    });
  });
});
