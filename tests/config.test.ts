import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FORGE_CONFIG_FILENAME,
  globToRegExp,
  loadForgeConfig,
  parsePermissionRule,
  ruleMatchesBashCommand,
  ruleMatchesCall,
} from '@/lib/config';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-config-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeConfig(content: string): string {
  const file = path.join(workspace, FORGE_CONFIG_FILENAME);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

describe('loadForgeConfig', () => {
  it('returns defaults when no forge.json exists', () => {
    const loaded = loadForgeConfig(workspace);
    expect(loaded.file).toBeNull();
    expect(loaded.errors).toEqual([]);
    expect(loaded.config).toEqual({
      permissions: { allow: [], ask: [], deny: [] },
      hooks: { preToolUse: [], postToolUse: [], runEnd: [] },
      mcpServers: {},
      sandbox: { mode: 'off', network: false, setup: [] },
    });
  });

  it('surfaces non-ENOENT read errors instead of treating them as absent', () => {
    fs.mkdirSync(path.join(workspace, FORGE_CONFIG_FILENAME));
    const loaded = loadForgeConfig(workspace);
    expect(loaded.file).toBe(path.join(workspace, FORGE_CONFIG_FILENAME));
    expect(loaded.errors.join('\n')).toContain('forge.json could not be read:');
    expect(loaded.config.sandbox.mode).toBe('off');
    expect(loaded.config.permissions).toEqual({ allow: [], ask: [], deny: [] });
  });

  it('loads allow and deny rules from a valid file', () => {
    writeConfig(
      JSON.stringify({
        permissions: {
          allow: ['bash(git status*)', 'web_search'],
          deny: ['bash(rm *)'],
        },
      }),
    );
    const loaded = loadForgeConfig(workspace);
    expect(loaded.errors).toEqual([]);
    expect(loaded.config.permissions.allow).toEqual(['bash(git status*)', 'web_search']);
    expect(loaded.config.permissions.deny).toEqual(['bash(rm *)']);
    expect(loaded.file).toBe(path.join(workspace, FORGE_CONFIG_FILENAME));
  });

  it('rejects non-http hook URLs through the schema refine', () => {
    writeConfig(JSON.stringify({ hooks: { preToolUse: ['ftp://example.com/hook'] } }));
    const loaded = loadForgeConfig(workspace);
    expect(loaded.errors.join('\n')).toContain('Hook URLs must be http or https');
  });

  it('fills in missing sections and unknown tools surface as errors', () => {
    writeConfig(JSON.stringify({ permissions: { allow: ['not_a_tool'] } }));
    const loaded = loadForgeConfig(workspace);
    expect(loaded.config.permissions.deny).toEqual([]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]).toContain('not_a_tool');
  });

  it('reports invalid JSON and falls back to defaults', () => {
    writeConfig('{ not json');
    const loaded = loadForgeConfig(workspace);
    expect(loaded.config.permissions.allow).toEqual([]);
    expect(loaded.errors[0]).toContain('not valid JSON');
  });

  it('rejects unknown keys and malformed sections', () => {
    writeConfig(JSON.stringify({ permission: { allow: ['bash'] } }));
    expect(loadForgeConfig(workspace).errors.length).toBeGreaterThan(0);

    writeConfig(JSON.stringify({ permissions: { allow: 'bash' } }));
    expect(loadForgeConfig(workspace).errors.length).toBeGreaterThan(0);

    writeConfig(JSON.stringify({ permissions: { deny: ['bash'], extra: 1 } }));
    expect(loadForgeConfig(workspace).errors.length).toBeGreaterThan(0);
  });

  it('ignores oversized config files', () => {
    writeConfig('x'.repeat(300 * 1024));
    const loaded = loadForgeConfig(workspace);
    expect(loaded.config.permissions.allow).toEqual([]);
    expect(loaded.errors[0]).toContain('too large');
  });
});

describe('parsePermissionRule', () => {
  it('parses bare tool rules and tool(specifier) rules', () => {
    expect(parsePermissionRule('web_search')).toEqual({
      tool: 'web_search',
      specifier: null,
      raw: 'web_search',
    });
    expect(parsePermissionRule('  bash(git status*) ')).toEqual({
      tool: 'bash',
      specifier: 'git status*',
      raw: 'bash(git status*)',
    });
    expect(parsePermissionRule('write_file(docs/**)')).toEqual({
      tool: 'write_file',
      specifier: 'docs/**',
      raw: 'write_file(docs/**)',
    });
  });

  it('rejects malformed rules', () => {
    expect(parsePermissionRule('')).toBeNull();
    expect(parsePermissionRule('   ')).toBeNull();
    expect(parsePermissionRule('not_a_tool')).toBeNull();
    expect(parsePermissionRule('bash(')).toBeNull();
    expect(parsePermissionRule('bash)')).toBeNull();
    expect(parsePermissionRule('(specifier)')).toBeNull();
    expect(parsePermissionRule('bash()')).toBeNull();
    expect(parsePermissionRule('bash(spec'.padEnd(400, 'x'))).toBeNull();
  });

  it('anchors the specifier between the first ( and the final )', () => {
    expect(parsePermissionRule('bash(a(b))')).toEqual({
      tool: 'bash',
      specifier: 'a(b)',
      raw: 'bash(a(b))',
    });
    expect(parsePermissionRule('bash(echo forge-smoke-$((6*7))*)')).toEqual({
      tool: 'bash',
      specifier: 'echo forge-smoke-$((6*7))*',
      raw: 'bash(echo forge-smoke-$((6*7))*)',
    });
    expect(
      ruleMatchesBashCommand(
        parsePermissionRule('bash(echo forge-smoke-$((6*7))*)')!,
        'echo forge-smoke-$((6*7))',
        'allow',
      ),
    ).toBe(true);
  });
});

describe('globToRegExp', () => {
  it('matches * inside a path segment only', () => {
    expect(globToRegExp('docs/*').test('docs/a.md')).toBe(true);
    expect(globToRegExp('docs/*').test('docs/sub/a.md')).toBe(false);
  });

  it('matches ** across separators', () => {
    expect(globToRegExp('docs/**').test('docs/a.md')).toBe(true);
    expect(globToRegExp('docs/**').test('docs/sub/deep/a.md')).toBe(true);
    expect(globToRegExp('docs/**').test('other/a.md')).toBe(false);
  });

  it('supports leading ** and single-char wildcards', () => {
    expect(globToRegExp('**/fixtures/x.ts').test('src/fixtures/x.ts')).toBe(true);
    expect(globToRegExp('**/fixtures/x.ts').test('fixtures/x.ts')).toBe(true);
    expect(globToRegExp('file-?.ts').test('file-a.ts')).toBe(true);
    expect(globToRegExp('file-?.ts').test('file-ab.ts')).toBe(false);
  });

  it('caches compiled regexes and keeps semantics past the cache limit', () => {
    expect(globToRegExp('docs/*')).toBe(globToRegExp('docs/*'));
    for (let i = 0; i < 600; i += 1) globToRegExp(`cache-filler-${i}/*`);
    expect(globToRegExp('docs/*').test('docs/a.md')).toBe(true);
    expect(globToRegExp('docs/*').test('docs/sub/a.md')).toBe(false);
    expect(globToRegExp('cache-filler-599/*').test('cache-filler-599/x')).toBe(true);
  });

  it('escapes regex metacharacters literally', () => {
    const regex = globToRegExp('a.b+c(d)e[f]g$h');
    expect(regex.test('a.b+c(d)e[f]g$h')).toBe(true);
    expect(regex.test('axb+c(d)e[f]g$h')).toBe(false);
  });
});

describe('ruleMatchesCall', () => {
  const rule = parsePermissionRule('write_file(docs/**)')!;

  it('requires the same tool', () => {
    expect(ruleMatchesCall(rule, 'write_file', 'docs/a.md')).toBe(true);
    expect(ruleMatchesCall(rule, 'edit_file', 'docs/a.md')).toBe(false);
  });

  it('bare rules match every specifier, spec rules need a specifier', () => {
    const bare = parsePermissionRule('web_search')!;
    expect(ruleMatchesCall(bare, 'web_search', null)).toBe(true);
    expect(ruleMatchesCall(bare, 'web_search', 'anything')).toBe(true);
    expect(ruleMatchesCall(rule, 'write_file', null)).toBe(false);
    expect(ruleMatchesCall(rule, 'write_file', '')).toBe(false);
  });
});

describe('ruleMatchesBashCommand', () => {
  it('deny rules hit when any subcommand matches', () => {
    const deny = parsePermissionRule('bash(rm *)')!;
    expect(ruleMatchesBashCommand(deny, 'ls && rm -rf build', 'deny')).toBe(true);
    expect(ruleMatchesBashCommand(deny, 'ls && git status', 'deny')).toBe(false);
  });

  it('allow rules require every subcommand to match', () => {
    const allow = parsePermissionRule('bash(git status*)')!;
    expect(ruleMatchesBashCommand(allow, 'git status', 'allow')).toBe(true);
    expect(ruleMatchesBashCommand(allow, 'git status && git log --oneline', 'allow')).toBe(false);
    expect(ruleMatchesBashCommand(allow, 'git status --short && npm test', 'allow')).toBe(false);
  });

  it('falls back to the whole command when nothing survives splitting', () => {
    const rule = parsePermissionRule('bash(echo*)')!;
    expect(ruleMatchesBashCommand(rule, '   ', 'allow')).toBe(false);
  });
});

describe('trailing-star rule fallbacks', () => {
  it('treats a null specifier as matching everything', () => {
    const rule = { tool: 'bash' as const, specifier: null, raw: 'bash' };
    expect(ruleMatchesBashCommand(rule, 'any command at all', 'allow')).toBe(true);
  });

  it('falls back to glob semantics when the body keeps glob syntax', () => {
    const inner = { tool: 'bash' as const, specifier: 'g*t *', raw: 'bash(g*t *)' };
    expect(ruleMatchesBashCommand(inner, 'git status', 'allow')).toBe(true);
    expect(ruleMatchesBashCommand(inner, 'got status', 'allow')).toBe(true);
    expect(ruleMatchesBashCommand(inner, 'git', 'allow')).toBe(false);
  });
});
