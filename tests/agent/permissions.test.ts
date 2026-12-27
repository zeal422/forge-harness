import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { canonicalPathKey } from '@/lib/workspace';
import {
  collectPermissionRules,
  evaluatePermission,
  proposeRule,
  ruleFromConfig,
  ruleFromRecord,
  specifierForTool,
  validateRuleInput,
  type PermissionRule,
} from '@/lib/agent/permissions';
import { summarizeToolArgs } from '@/lib/tools/summarize';

describe('evaluatePermission', () => {
  it('always allows read-only tools', () => {
    for (const mode of ['auto', 'default', 'plan'] as const) {
      expect(evaluatePermission({ tool: 'read_file', risk: 'read', mode }).decision).toBe('allow');
      expect(evaluatePermission({ tool: 'glob', risk: 'read', mode }).decision).toBe('allow');
    }
  });

  it('always allows interactive tools', () => {
    for (const mode of ['auto', 'default', 'plan'] as const) {
      expect(evaluatePermission({ tool: 'ask_user', risk: 'interactive', mode }).decision).toBe(
        'allow',
      );
      expect(evaluatePermission({ tool: 'todo_write', risk: 'interactive', mode }).decision).toBe(
        'allow',
      );
    }
  });

  it('allows network reads in every mode', () => {
    for (const mode of ['auto', 'default', 'plan'] as const) {
      expect(evaluatePermission({ tool: 'web_search', risk: 'network', mode }).decision).toBe(
        'allow',
      );
    }
  });

  it('asks before write and execute tools in default mode', () => {
    const write = evaluatePermission({ tool: 'write_file', risk: 'write', mode: 'default' });
    expect(write.decision).toBe('ask');
    expect(write.reason).toMatch(/workspace/);
    const bash = evaluatePermission({ tool: 'bash', risk: 'execute', mode: 'default' });
    expect(bash.decision).toBe('ask');
    const subagent = evaluatePermission({ tool: 'subagent', risk: 'execute', mode: 'default' });
    expect(subagent.decision).toBe('ask');
  });

  it('denies mutations in plan mode without asking', () => {
    const result = evaluatePermission({ tool: 'edit_file', risk: 'write', mode: 'plan' });
    expect(result.decision).toBe('deny');
    expect(result.reason).toMatch(/Plan mode is read-only/);
    expect(evaluatePermission({ tool: 'bash', risk: 'execute', mode: 'plan' }).decision).toBe(
      'deny',
    );
  });

  it('allows everything in auto mode', () => {
    expect(evaluatePermission({ tool: 'bash', risk: 'execute', mode: 'auto' }).decision).toBe(
      'allow',
    );
    expect(evaluatePermission({ tool: 'write_file', risk: 'write', mode: 'auto' }).decision).toBe(
      'allow',
    );
  });

  it('honours a per-run allowed tool list', () => {
    const allowed = new Set(['bash']);
    const result = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'default',
      allowedTools: allowed,
    });
    expect(result.decision).toBe('allow');
    expect(
      evaluatePermission({
        tool: 'write_file',
        risk: 'write',
        mode: 'default',
        allowedTools: allowed,
      }).decision,
    ).toBe('ask');
  });
});

describe('summarizeToolArgs', () => {
  it('picks a human-readable summary per tool', () => {
    expect(summarizeToolArgs('bash', { command: 'npm test -- --watch' })).toBe(
      'npm test -- --watch',
    );
    expect(summarizeToolArgs('read_file', { path: 'src/a.ts' })).toBe('src/a.ts');
    expect(summarizeToolArgs('write_file', { path: 'src/b.ts' })).toBe('src/b.ts');
    expect(summarizeToolArgs('edit_file', { path: 'src/c.ts' })).toBe('src/c.ts');
    expect(summarizeToolArgs('glob', { pattern: '**/*.ts' })).toBe('**/*.ts');
    expect(summarizeToolArgs('grep', { pattern: 'TODO' })).toBe('TODO');
    expect(summarizeToolArgs('web_search', { query: 'vitest coverage' })).toBe('vitest coverage');
    expect(summarizeToolArgs('fetch_url', { url: 'https://example.com' })).toBe(
      'https://example.com',
    );
    expect(summarizeToolArgs('subagent', { description: 'research' })).toBe('research');
    expect(summarizeToolArgs('ask_user', { question: 'Which one?' })).toBe('Which one?');
    expect(summarizeToolArgs('todo_write', { todos: [1, 2, 3] })).toBe('3 tasks');
    expect(summarizeToolArgs('todo_write', { todos: [1] })).toBe('1 task');
  });

  it('handles long and missing arguments safely', () => {
    expect(summarizeToolArgs('bash', { command: 'x'.repeat(300) })).toHaveLength(160);
    expect(summarizeToolArgs('ask_user', { question: 'y'.repeat(300) })).toHaveLength(160);
    expect(summarizeToolArgs('bash', {})).toBe('');
    expect(summarizeToolArgs('read_file', {})).toBe('');
    expect(summarizeToolArgs('write_file', {})).toBe('');
    expect(summarizeToolArgs('edit_file', {})).toBe('');
    expect(summarizeToolArgs('glob', {})).toBe('');
    expect(summarizeToolArgs('grep', {})).toBe('');
    expect(summarizeToolArgs('web_search', {})).toBe('');
    expect(summarizeToolArgs('fetch_url', {})).toBe('');
    expect(summarizeToolArgs('subagent', {})).toBe('');
    expect(summarizeToolArgs('ask_user', {})).toBe('');
    expect(summarizeToolArgs('todo_write', {})).toBe('0 tasks');
    expect(summarizeToolArgs('todo_write', { todos: 'not-an-array' })).toBe('0 tasks');
    expect(summarizeToolArgs('list_dir', {})).toBe('');
  });
});

describe('evaluatePermission with rules', () => {
  const deny = (raw: string): PermissionRule => ruleFromConfig(raw, 'deny')!;
  const allow = (raw: string): PermissionRule => ruleFromConfig(raw, 'allow')!;

  it('deny rules beat every mode and risk level', () => {
    const rules = [deny('bash(rm *)')];
    const auto = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'auto',
      specifier: 'rm -rf build',
      rules,
    });
    expect(auto.decision).toBe('deny');
    expect(auto.reason).toContain('rm *');

    const read = evaluatePermission({
      tool: 'read_file',
      risk: 'read',
      mode: 'auto',
      specifier: '.env',
      rules: [deny('read_file(.env*)')],
    });
    expect(read.decision).toBe('deny');

    const network = evaluatePermission({
      tool: 'fetch_url',
      risk: 'network',
      mode: 'auto',
      specifier: 'https://evil.example.com/x',
      rules: [deny('fetch_url(domain:evil.example.com)')],
    });
    expect(network.decision).toBe('deny');
  });

  it('allow rules skip approval in default mode', () => {
    const result = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'default',
      specifier: 'git status',
      rules: [allow('bash(git status*)')],
    });
    expect(result.decision).toBe('allow');
    expect(result.reason).toContain('git status*');
  });

  it('allow rules do not bypass plan mode', () => {
    const result = evaluatePermission({
      tool: 'write_file',
      risk: 'write',
      mode: 'plan',
      specifier: 'docs/notes.md',
      rules: [allow('write_file(docs/**)')],
    });
    expect(result.decision).toBe('deny');
    expect(result.reason).toMatch(/Plan mode is read-only/);
  });

  it('compound bash commands need every subcommand to match allow rules', () => {
    const rules = [allow('bash(git status*)')];
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'execute',
        mode: 'default',
        specifier: 'git status && git diff --stat',
        rules,
      }).decision,
    ).toBe('ask');
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'execute',
        mode: 'default',
        specifier: 'git status',
        rules,
      }).decision,
    ).toBe('allow');
    expect(
      evaluatePermission({
        tool: 'bash',
        risk: 'execute',
        mode: 'default',
        specifier: 'git status && rm -rf build',
        rules: [allow('bash(git status*)'), deny('bash(rm *)')],
      }).decision,
    ).toBe('deny');
  });

  it('bare tool rules match any specifier and rules without a match fall through', () => {
    expect(
      evaluatePermission({
        tool: 'web_search',
        risk: 'network',
        mode: 'plan',
        specifier: null,
        rules: [allow('web_search')],
      }).decision,
    ).toBe('allow');
    expect(
      evaluatePermission({
        tool: 'write_file',
        risk: 'write',
        mode: 'default',
        specifier: 'src/other.ts',
        rules: [allow('write_file(docs/**)')],
      }).decision,
    ).toBe('ask');
  });
});

describe('specifierForTool', () => {
  const workspace = '/tmp/forge-spec';

  it('uses the command line for bash', () => {
    expect(specifierForTool('bash', { command: 'ls -la' }, workspace)).toBe('ls -la');
    expect(specifierForTool('bash', { cmd: 'echo hi' }, workspace)).toBe('echo hi');
    expect(specifierForTool('bash', {}, workspace)).toBeNull();
  });

  it('normalizes file paths relative to the workspace', () => {
    expect(specifierForTool('write_file', { path: 'docs/a.md' }, workspace)).toBe('docs/a.md');
    expect(specifierForTool('read_file', { path: `${workspace}/src/x.ts` }, workspace)).toBe(
      'src/x.ts',
    );
    expect(specifierForTool('edit_file', { path: '../outside' }, workspace)).toBe('../outside');
    expect(specifierForTool('list_dir', { path: '.' }, workspace)).toBe('.');
    expect(specifierForTool('read_file', {}, workspace)).toBeNull();
  });

  it('rejects a relative workspace instead of anchoring on cwd', () => {
    expect(() => specifierForTool('write_file', { path: 'docs/a.md' }, 'rel/ws')).toThrow(
      /must be absolute/,
    );
    expect(() => specifierForTool('read_file', { path: 'a.txt' }, '')).toThrow(/must be absolute/);
  });

  it('passes patterns and urls through and returns null for specifier-less tools', () => {
    expect(specifierForTool('glob', { pattern: '**/*.ts' }, workspace)).toBe('**/*.ts');
    expect(specifierForTool('grep', { pattern: 'TODO' }, workspace)).toBe('TODO');
    expect(specifierForTool('fetch_url', { url: 'https://example.com/x' }, workspace)).toBe(
      'https://example.com/x',
    );
    expect(specifierForTool('fetch_url', {}, workspace)).toBeNull();
    expect(specifierForTool('web_search', { query: 'x' }, workspace)).toBeNull();
    expect(specifierForTool('todo_write', { todos: [] }, workspace)).toBeNull();
  });
});

describe('ruleFromConfig and ruleFromRecord', () => {
  it('builds rules from config strings', () => {
    expect(ruleFromConfig('bash(git status*)', 'allow')).toEqual({
      tool: 'bash',
      specifier: 'git status*',
      effect: 'allow',
      raw: 'bash(git status*)',
    });
    expect(ruleFromConfig('bogus_rule(', 'allow')).toBeNull();
  });

  it('builds rules from stored rows', () => {
    expect(ruleFromRecord('bash', 'git status*', 'allow')!.raw).toBe('bash(git status*)');
    expect(ruleFromRecord('web_search', '', 'deny')).toEqual({
      tool: 'web_search',
      specifier: null,
      effect: 'deny',
      raw: 'web_search',
    });
    expect(ruleFromRecord('nope_tool', 'x', 'allow')).toBeNull();
  });
});

describe('proposeRule', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-propose-'));
  afterAll(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('proposes a command prefix for bash', () => {
    expect(proposeRule('bash', { command: 'npm run build --silent' }, workspace)).toEqual({
      tool: 'bash',
      specifier: 'npm run build*',
      effect: 'allow',
      raw: 'bash(npm run build*)',
    });
    expect(proposeRule('bash', { command: 'git status' }, workspace)!.specifier).toBe(
      'git status*',
    );
    expect(proposeRule('bash', { cmd: 'ls -la src' }, workspace)!.specifier).toBe('ls -la src*');
    expect(proposeRule('bash', {}, workspace)).toBeNull();
  });

  it('proposes a directory glob for file writes', () => {
    expect(proposeRule('write_file', { path: 'docs/guide.md' }, workspace)).toEqual({
      tool: 'write_file',
      specifier: 'docs/**',
      effect: 'allow',
      raw: 'write_file(docs/**)',
    });
    expect(proposeRule('edit_file', { path: 'README.md' }, workspace)).toMatchObject({
      tool: 'edit_file',
      specifier: '*',
    });
    expect(proposeRule('write_file', { path: '../escape.md' }, workspace)).toBeNull();
    expect(proposeRule('write_file', {}, workspace)).toBeNull();
  });

  it('proposes a domain rule for fetch_url and a bare tool otherwise', () => {
    expect(proposeRule('fetch_url', { url: 'https://github.com:443/x' }, workspace)).toEqual({
      tool: 'fetch_url',
      specifier: 'domain:github.com',
      effect: 'allow',
      raw: 'fetch_url(domain:github.com)',
    });
    expect(proposeRule('fetch_url', { url: 'not-a-url' }, workspace)).toBeNull();
    expect(proposeRule('web_search', { query: 'vitest' }, workspace)).toEqual({
      tool: 'web_search',
      specifier: null,
      effect: 'allow',
      raw: 'web_search',
    });
  });
});

describe('collectPermissionRules', () => {
  let workspace: string;
  let store: HarnessStore;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-collect-'));
    store = new HarnessStore(':memory:');
  });

  afterEach(() => {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('merges forge.json rules and stored rules, skipping invalid entries', () => {
    fs.writeFileSync(
      path.join(workspace, 'forge.json'),
      JSON.stringify({
        permissions: {
          allow: ['bash(git status*)', 'garbage(('],
          deny: ['bash(rm *)'],
        },
      }),
      'utf8',
    );
    const session = store.createSession();
    store.addPermissionRule({
      tool: 'write_file',
      pattern: 'docs/**',
      effect: 'allow',
      scope: 'session',
      sessionId: session.id,
    });
    store.addPermissionRule({ tool: 'fetch_url', pattern: 'domain:github.com', effect: 'deny' });

    const rules = collectPermissionRules(workspace, store, session.id);
    expect(rules.map((rule) => rule.raw)).toEqual([
      'bash(git status*)',
      'bash(rm *)',
      'write_file(docs/**)',
      'fetch_url(domain:github.com)',
    ]);
  });

  it('skips stored rules whose tool no longer validates', () => {
    const session = store.createSession();
    store.addPermissionRule({ tool: 'bogus_tool', pattern: 'x*', effect: 'allow' });
    expect(collectPermissionRules(workspace, store, session.id)).toEqual([]);
  });

  it('normalizes a global rule sessionId to null so session deletion cannot cascade it', () => {
    const session = store.createSession();
    const rule = store.addPermissionRule({
      tool: 'bash',
      pattern: 'ls *',
      effect: 'allow',
      scope: 'global',
      sessionId: session.id,
    });
    expect(rule.sessionId).toBeNull();
    store.deleteSession(session.id);
    expect(store.listPermissionRules().map((entry) => entry.pattern)).toContain('ls *');
  });

  it('collects forge.json ask rules and stored ask rules', () => {
    fs.writeFileSync(
      path.join(workspace, 'forge.json'),
      JSON.stringify({ permissions: { ask: ['bash(deploy *)'] } }),
      'utf8',
    );
    const session = store.createSession();
    store.addPermissionRule({ tool: 'read_file', pattern: '.env*', effect: 'ask' });
    const rules = collectPermissionRules(workspace, store, session.id);
    expect(rules.map((rule) => `${rule.effect}:${rule.raw}`)).toEqual([
      'ask:bash(deploy *)',
      'ask:read_file(.env*)',
    ]);
  });

  it('in an untrusted workspace drops forge.json allows but keeps deny, ask, and stored rules', () => {
    // Scope split: stored global allows stay as cross-workspace user
    // policy, stored workspace and session allows drop, and stored ask
    // and deny from every scope stay.
    fs.writeFileSync(
      path.join(workspace, 'forge.json'),
      JSON.stringify({
        permissions: {
          allow: ['bash(git status*)'],
          deny: ['bash(rm *)'],
          ask: ['bash(deploy *)'],
        },
      }),
      'utf8',
    );
    const session = store.createSession();
    store.addPermissionRule({ tool: 'bash', pattern: 'ls *', effect: 'allow' });
    store.addPermissionRule({
      tool: 'bash',
      pattern: 'make test*',
      effect: 'allow',
      scope: 'workspace',
      workspacePath: canonicalPathKey(workspace),
    });
    store.addPermissionRule({
      tool: 'bash',
      pattern: 'make lint*',
      effect: 'allow',
      scope: 'session',
      sessionId: session.id,
    });
    store.addPermissionRule({
      tool: 'bash',
      pattern: 'sudo *',
      effect: 'deny',
      scope: 'workspace',
      workspacePath: canonicalPathKey(workspace),
    });
    const rules = collectPermissionRules(workspace, store, session.id, [], { trusted: false });
    expect(rules.map((rule) => `${rule.effect}:${rule.raw}`)).toEqual([
      'deny:bash(rm *)',
      'ask:bash(deploy *)',
      'allow:bash(ls *)',
      'deny:bash(sudo *)',
    ]);
    const trustedRulesScoped = collectPermissionRules(workspace, store, session.id);
    expect(trustedRulesScoped.map((rule) => rule.raw)).toContain('bash(make test*)');
    expect(trustedRulesScoped.map((rule) => rule.raw)).toContain('bash(make lint*)');
    // Trusted is the default when the option is omitted.
    const trustedRules = collectPermissionRules(workspace, store, session.id);
    expect(trustedRules.map((rule) => rule.raw)).toContain('bash(git status*)');
  });

  it('scopes workspace rules to the canonical workspace path', () => {
    const session = store.createSession();
    store.addPermissionRule({
      tool: 'bash',
      pattern: 'make test*',
      effect: 'allow',
      scope: 'workspace',
      workspacePath: canonicalPathKey(workspace),
    });
    store.addPermissionRule({
      tool: 'bash',
      pattern: 'make lint*',
      effect: 'allow',
      scope: 'workspace',
      workspacePath: canonicalPathKey(path.join(workspace, 'other')),
    });
    const rules = collectPermissionRules(workspace, store, session.id);
    expect(rules.map((rule) => rule.raw)).toEqual(['bash(make test*)']);
  });

  it('returns an empty list without config or stored rules', () => {
    const session = store.createSession();
    expect(collectPermissionRules(workspace, store, session.id)).toEqual([]);
  });
});

describe('proposeRule edge cases', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-propose-edge-'));
  afterAll(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('returns null when the command reduces to operators or the path is the root', () => {
    expect(proposeRule('bash', { command: '&& ; ||' }, workspace)).toBeNull();
    expect(proposeRule('write_file', { path: '.' }, workspace)).toBeNull();
    expect(proposeRule('edit_file', { path: `${workspace}/../outside.md` }, workspace)).toBeNull();
  });
});

describe('rule application edge cases', () => {
  const denyRule = {
    tool: 'fetch_url' as const,
    specifier: 'domain:example.com',
    effect: 'deny' as const,
    raw: 'fetch_url(domain:example.com)',
  };

  it('matches subdomains and rejects non-matching hosts', () => {
    const sub = evaluatePermission({
      tool: 'fetch_url',
      risk: 'network',
      mode: 'default',
      specifier: 'https://sub.example.com/page',
      rules: [denyRule],
    });
    expect(sub.decision).toBe('deny');

    const other = evaluatePermission({
      tool: 'fetch_url',
      risk: 'network',
      mode: 'default',
      specifier: 'https://other.com/page',
      rules: [denyRule],
    });
    expect(other.decision).toBe('allow');
  });

  it('ignores domain rules when the specifier is not a parseable URL', () => {
    const verdict = evaluatePermission({
      tool: 'fetch_url',
      risk: 'network',
      mode: 'default',
      specifier: 'not a url',
      rules: [denyRule],
    });
    expect(verdict.decision).toBe('allow');
  });

  it('returns null specifiers for empty tool arguments', () => {
    expect(specifierForTool('glob', {}, '/tmp/forge-spec')).toBeNull();
    expect(specifierForTool('grep', { pattern: '   ' }, '/tmp/forge-spec')).toBeNull();
    expect(specifierForTool('grep', { pattern: 'todo' }, '/tmp/forge-spec')).toBe('todo');
    expect(specifierForTool('fetch_url', { url: '' }, '/tmp/forge-spec')).toBeNull();
  });
});

describe('rule validation', () => {
  it('rejects unknown tools and malformed patterns', () => {
    expect(validateRuleInput('not-a-tool', 'x')).toMatchObject({ ok: false });
    expect(validateRuleInput('not-a-tool', 'x')).toMatchObject({
      error: 'Unknown tool "not-a-tool".',
    });
    const oversized = 'x'.repeat(301);
    expect(validateRuleInput('bash', oversized)).toMatchObject({ ok: false });
    expect(validateRuleInput('bash', oversized)).toMatchObject({ error: /Invalid rule pattern/ });
    expect(validateRuleInput('bash', 'git *')).toEqual({ ok: true });
  });

  it('proposes directory-scoped rules for nested paths', () => {
    const rule = proposeRule('write_file', { path: 'sub/file.txt' }, '/tmp/forge-spec');
    expect(rule).toMatchObject({ specifier: 'sub/**', effect: 'allow' });
    const root = proposeRule('write_file', { path: 'top.txt' }, '/tmp/forge-spec');
    expect(root).toMatchObject({ specifier: '*' });
  });

  it('returns null for a fetch rule without a usable URL', () => {
    expect(proposeRule('fetch_url', {}, '/tmp/forge-spec')).toBeNull();
  });
});

describe('rule applicability arms', () => {
  const denyBash = (specifier: string | null): PermissionRule => ({
    tool: 'bash',
    specifier,
    effect: 'deny',
    raw: 'bash(git *)',
  });

  it('ignores rules for a different tool', () => {
    const result = evaluatePermission({
      tool: 'write_file',
      risk: 'write',
      mode: 'auto',
      specifier: 'src/file.ts',
      rules: [denyBash('git *')],
    });
    expect(result.decision).toBe('allow');
  });

  it('applies a bare-tool rule to every specifier', () => {
    const result = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'auto',
      specifier: 'anything',
      rules: [denyBash(null)],
    });
    expect(result.decision).toBe('deny');
  });

  it('matches an exact bash specifier without a trailing star through the glob fallback', () => {
    const result = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'default',
      specifier: 'git status',
      rules: [{ tool: 'bash', specifier: 'git status', effect: 'allow', raw: 'bash(git status)' }],
    });
    expect(result.decision).toBe('allow');
    expect(result.reason).toContain('permission rule');
  });

  it('does not apply a scoped rule when the call has no specifier', () => {
    const result = evaluatePermission({
      tool: 'bash',
      risk: 'execute',
      mode: 'auto',
      specifier: null,
      rules: [denyBash('git *')],
    });
    expect(result.decision).toBe('allow');
  });

  it('skips invalid forge.json allow, ask, and deny entries while collecting', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-collect-invalid-'));
    const store = new HarnessStore(':memory:');
    try {
      fs.writeFileSync(
        path.join(workspace, 'forge.json'),
        JSON.stringify({
          permissions: { allow: ['bogus-entry'], ask: ['also-bogus-ask'], deny: ['also-bogus'] },
        }),
        'utf8',
      );
      const session = store.createSession();
      expect(collectPermissionRules(workspace, store, session.id)).toEqual([]);
    } finally {
      store.close();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
