import { describe, expect, it } from 'vitest';
import {
  effectiveAgentPermissionRules,
  evaluatePermission,
  ruleFromConfig,
  proposeRule,
  ruleFromRecord,
  specifierForTool,
  stricterPermissionMode,
  type PermissionRule,
} from '@/lib/agent/permissions';
describe('evaluatePermission with ask rules', () => {
  const ask = (raw: string): PermissionRule => ruleFromConfig(raw, 'ask')!;
  const allow = (raw: string): PermissionRule => ruleFromConfig(raw, 'allow')!;
  const deny = (raw: string): PermissionRule => ruleFromConfig(raw, 'deny')!;

  it('forces approval in auto mode and names the ask rule', () => {
    const result = evaluatePermission({
      tool: 'write_file',
      risk: 'write',
      mode: 'auto',
      specifier: 'docs/x.md',
      rules: [ask('write_file(docs/**)')],
    });
    expect(result.decision).toBe('ask');
    expect(result.reason).toContain('write_file(docs/**)');
  });

  it('ask beats allow rules, the run allowlist, and auto together', () => {
    const result = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'auto',
      allowedTools: new Set(['bash']),
      specifier: 'git status',
      rules: [allow('bash(git status*)'), ask('bash(git status*)')],
    });
    expect(result.decision).toBe('ask');
    expect(result.reason).toContain('bash(git status*)');
  });

  it('re-gates read, network, interactive, and read-only bash tools', () => {
    expect(
      evaluatePermission({
        tool: 'read_file',
        risk: 'read',
        mode: 'auto',
        specifier: '.env',
        rules: [ask('read_file(.env*)')],
      }).decision,
    ).toBe('ask');
    expect(
      evaluatePermission({
        tool: 'fetch_url',
        risk: 'network',
        mode: 'plan',
        specifier: 'https://example.com/x',
        rules: [ask('fetch_url(domain:example.com)')],
      }).decision,
    ).toBe('ask');
    expect(
      evaluatePermission({
        tool: 'ask_user',
        risk: 'interactive',
        mode: 'auto',
        specifier: null,
        rules: [ask('ask_user')],
      }).decision,
    ).toBe('ask');
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'read',
        mode: 'auto',
        specifier: 'ls -la',
        rules: [ask('bash(ls *)')],
      }).decision,
    ).toBe('ask');
  });

  it('plan gate denies write/execute ask matches but lets plan reads ask', () => {
    const write = evaluatePermission({
      tool: 'write_file',
      risk: 'write',
      mode: 'plan',
      specifier: 'docs/x.md',
      rules: [ask('write_file(docs/**)')],
    });
    expect(write.decision).toBe('deny');
    expect(write.reason).toMatch(/Plan mode is read-only/);
    const read = evaluatePermission({
      tool: 'read_file',
      risk: 'read',
      mode: 'plan',
      specifier: '.env',
      rules: [ask('read_file(.env*)')],
    });
    expect(read.decision).toBe('ask');
  });

  it('deny still beats ask', () => {
    const result = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'auto',
      specifier: 'rm -rf build',
      rules: [ask('bash(rm *)'), deny('bash(rm *)')],
    });
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('Blocked by permission rule');
  });

  it('bash ask matches any subcommand while allow needs every one', () => {
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'execute',
        mode: 'auto',
        specifier: 'rm -rf build && git status',
        rules: [ask('bash(git status*)')],
      }).decision,
    ).toBe('ask');
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'execute',
        mode: 'default',
        specifier: 'git status && git diff',
        rules: [allow('bash(git status*)')],
      }).decision,
    ).toBe('ask');
  });

  it('bare ask rules cover the whole tool and misses fall through', () => {
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'execute',
        mode: 'auto',
        specifier: 'anything at all',
        rules: [ask('bash')],
      }).decision,
    ).toBe('ask');
    const miss = evaluatePermission({
      tool: 'write_file',
      risk: 'write',
      mode: 'auto',
      specifier: 'src/x.ts',
      rules: [ask('write_file(docs/**)')],
    });
    expect(miss.decision).toBe('allow');
    expect(miss.reason).toMatch(/Auto mode/);
  });

  it('builds ask rules from config strings and stored records', () => {
    expect(ruleFromConfig('bash(git *)', 'ask')).toEqual({
      tool: 'bash',
      specifier: 'git *',
      effect: 'ask',
      raw: 'bash(git *)',
    });
    expect(ruleFromRecord('read_file', '.env*', 'ask')!.effect).toBe('ask');
  });
});

describe('file_path alias in permission specifiers', () => {
  const workspace = '/tmp/forge-spec';

  it('reads the path from file_path for read, write, and edit tools', () => {
    for (const tool of ['read_file', 'write_file', 'edit_file', 'list_dir'] as const) {
      expect(specifierForTool(tool, { file_path: 'docs/x.md' }, workspace)).toBe('docs/x.md');
    }
    expect(specifierForTool('read_file', { file_path: `${workspace}/src/x.ts` }, workspace)).toBe(
      'src/x.ts',
    );
  });

  it('treats a null path argument as no specifier', () => {
    expect(specifierForTool('read_file', { path: null }, workspace)).toBeNull();
  });

  it('keeps path winning when both path and file_path are present', () => {
    expect(
      specifierForTool('write_file', { path: 'docs/a.md', file_path: 'src/b.md' }, workspace),
    ).toBe('docs/a.md');
  });

  it('matches ask, deny, and allow rules against file_path calls', () => {
    const ask = ruleFromConfig('read_file(docs/**)', 'ask')!;
    expect(
      evaluatePermission({
        tool: 'read_file',
        risk: 'read',
        mode: 'auto',
        specifier: specifierForTool('read_file', { file_path: 'docs/x.md' }, workspace),
        rules: [ask],
      }).decision,
    ).toBe('ask');

    const deny = ruleFromConfig('write_file(docs/**)', 'deny')!;
    expect(
      evaluatePermission({
        tool: 'edit_file',
        risk: 'write',
        mode: 'default',
        specifier: specifierForTool('edit_file', { file_path: 'docs/x.md' }, workspace),
        rules: [ruleFromConfig('edit_file(docs/**)', 'deny')!],
      }).decision,
    ).toBe('deny');
    expect(deny.tool).toBe('write_file');

    const allow = ruleFromConfig('write_file(docs/**)', 'allow')!;
    expect(
      evaluatePermission({
        tool: 'write_file',
        risk: 'write',
        mode: 'default',
        specifier: specifierForTool('write_file', { file_path: 'docs/x.md' }, workspace),
        rules: [allow],
      }).decision,
    ).toBe('allow');
  });

  it('proposes the same scoped rule for file_path and path calls', () => {
    const viaAlias = proposeRule('write_file', { file_path: 'docs/x.md' }, workspace);
    const viaPath = proposeRule('write_file', { path: 'docs/x.md' }, workspace);
    expect(viaAlias).toEqual(viaPath);
    expect(viaAlias).toMatchObject({ specifier: 'docs/**' });
    expect(proposeRule('edit_file', { file_path: 'docs/x.md' }, workspace)).toMatchObject({
      specifier: 'docs/**',
    });
  });
});

describe('subagent mode clamp and rule combination', () => {
  it('takes the stricter of parent and agent modes in every combination', () => {
    const modes = ['auto', 'default', 'plan'] as const;
    const rank = { auto: 0, default: 1, plan: 2 };
    for (const parent of modes) {
      expect(stricterPermissionMode(parent, null)).toBe(parent);
      expect(stricterPermissionMode(parent, undefined)).toBe(parent);
      for (const agent of modes) {
        expect(stricterPermissionMode(parent, agent)).toBe(
          rank[agent] > rank[parent] ? agent : parent,
        );
      }
    }
  });

  it('keeps parent rules first and drops agent allows when untrusted', () => {
    const parent = ruleFromConfig('bash(rm *)', 'deny')!;
    const agentAllow = ruleFromConfig('bash(git *)', 'allow')!;
    const agentAsk = ruleFromConfig('bash(deploy *)', 'ask')!;
    const agentDeny = ruleFromConfig('write_file(secrets/**)', 'deny')!;
    expect(
      effectiveAgentPermissionRules([parent], [agentAllow, agentAsk, agentDeny], true),
    ).toEqual([parent, agentAllow, agentAsk, agentDeny]);
    expect(
      effectiveAgentPermissionRules([parent], [agentAllow, agentAsk, agentDeny], false),
    ).toEqual([parent, agentAsk, agentDeny]);
    expect(effectiveAgentPermissionRules(undefined, [agentAllow], false)).toEqual([]);
  });
});
