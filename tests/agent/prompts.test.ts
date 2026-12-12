import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt, collectGitInfo, collectProjectInstructions } from '@/lib/agent/prompts';
import { getTool, getToolsForRun, toolIndexForPrompt } from '@/lib/tools/registry';

describe('collectGitInfo', () => {
  let repo: string;

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-git-'));
    const run = (args: string[]) =>
      spawnSync('git', args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@t',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@t',
        },
      });
    run(['init', '-q']);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
    run(['add', '.']);
    run(['commit', '-qm', 'first commit']);
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'changes\n');
  });

  afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('collects branch, status and commits from a real repo', () => {
    const info = collectGitInfo(repo);
    expect(info.isRepo).toBe(true);
    expect(info.branch).toBeTruthy();
    expect(info.status.some((line) => line.includes('dirty.txt'))).toBe(true);
    expect(info.recentCommits[0]).toContain('first commit');
  });

  it('renders empty status and commit lists for a clean repo', () => {
    const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-clean-'));
    const run = (args: string[]) =>
      spawnSync('git', args, {
        cwd: clean,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@t',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@t',
        },
      });
    run(['init', '-q']);
    fs.writeFileSync(path.join(clean, 'a.txt'), 'a\n');
    run(['add', '.']);
    run(['commit', '-qm', 'init']);

    const info = collectGitInfo(clean);
    expect(info.status).toEqual([]);
    expect(info.recentCommits[0]).toContain('init');

    const prompt = buildSystemPrompt({
      workspace: clean,
      mode: 'auto',
      todos: [],
      model: 'm',
      toolIndex: '',
      git: info,
    });
    expect(prompt).toContain('(clean)');
    fs.rmSync(clean, { recursive: true, force: true });
  });

  it('reports a non-repository workspace', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-plain-'));
    const info = collectGitInfo(plain);
    expect(info.isRepo).toBe(false);
    expect(info.branch).toBeNull();
    fs.rmSync(plain, { recursive: true, force: true });
  });
});

describe('buildSystemPrompt', () => {
  it('includes the workspace, mode guidance, todos and tool index', () => {
    const tools = getToolsForRun();
    const prompt = buildSystemPrompt({
      workspace: '/tmp/demo-workspace',
      mode: 'default',
      todos: [
        { id: 't1', content: 'inspect repo', status: 'completed' },
        { id: 't2', content: 'write tests', status: 'in_progress' },
      ],
      model: 'glm-4-plus',
      toolIndex: toolIndexForPrompt(tools),
      git: { branch: 'main', status: ['M a.ts'], recentCommits: ['abc first'], isRepo: true },
    });
    expect(prompt).toContain('/tmp/demo-workspace');
    expect(prompt).toContain('Default mode');
    expect(prompt).toContain('[x] inspect repo');
    expect(prompt).toContain('[>] write tests');
    expect(prompt).toContain('- bash:');
    expect(prompt).toContain('M a.ts');
    expect(prompt).toContain('Do not rewrite git history');
  });

  it('describes plan mode as read-only and handles empty todos', () => {
    const prompt = buildSystemPrompt({
      workspace: '/tmp/plan',
      mode: 'plan',
      todos: [],
      model: 'm',
      toolIndex: '- read_file: read',
    });
    expect(prompt).toContain('Plan mode');
    expect(prompt).toContain('(no todos yet)');
  });

  it('renders detached, clean and commit-less git states', () => {
    const prompt = buildSystemPrompt({
      workspace: '/tmp/bare',
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      git: { isRepo: true, branch: null, status: [], recentCommits: [] },
    });
    expect(prompt).toContain('detached HEAD');
    expect(prompt).toContain('(clean)');
    expect(prompt).toContain('(none)');
  });

  it('marks truncated project instructions', () => {
    const prompt = buildSystemPrompt({
      workspace: '/tmp/instr',
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      instructions: { file: 'AGENTS.md', content: 'guidance', truncated: true },
    });
    expect(prompt).toContain('truncated to 8KB');
  });

  it('uses the subagent tool subset', () => {
    const subTools = getToolsForRun({ subagent: true });
    expect(subTools.map((tool) => tool.name)).not.toContain('subagent');
    expect(subTools.map((tool) => tool.name)).not.toContain('ask_user');
    expect(subTools.map((tool) => tool.name)).not.toContain('todo_write');
    expect(subTools.map((tool) => tool.name)).toContain('bash');
    expect(getTool('bash').name).toBe('bash');
  });
});

describe('collectProjectInstructions', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-instr-'));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('returns null when no instruction file exists', () => {
    expect(collectProjectInstructions(workspace)).toBeNull();
  });

  it('reads AGENTS.md first', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Agents\nUse pnpm.');
    fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), '# Claude');
    const instructions = collectProjectInstructions(workspace);
    expect(instructions).toMatchObject({
      file: 'AGENTS.md',
      content: '# Agents\nUse pnpm.',
      truncated: false,
    });
  });

  it('falls back to CLAUDE.md and then GEMINI.md', () => {
    fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), '# Claude rules');
    expect(collectProjectInstructions(workspace)).toMatchObject({ file: 'CLAUDE.md' });

    fs.rmSync(path.join(workspace, 'CLAUDE.md'));
    fs.writeFileSync(path.join(workspace, 'GEMINI.md'), '# Gemini rules');
    expect(collectProjectInstructions(workspace)).toMatchObject({ file: 'GEMINI.md' });
  });

  it('skips empty files and directories', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '   ');
    fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), '# Claude rules');
    expect(collectProjectInstructions(workspace)).toMatchObject({ file: 'CLAUDE.md' });

    fs.rmSync(path.join(workspace, 'CLAUDE.md'));
    fs.mkdirSync(path.join(workspace, 'GEMINI.md'));
    expect(collectProjectInstructions(workspace)).toBeNull();
  });

  it('truncates oversized files to 8KB', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'a'.repeat(20_000));
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.truncated).toBe(true);
    expect(instructions.content.length).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(instructions.content, 'utf8')).toBeLessThanOrEqual(8192);
  });

  it('injects the instructions block into the system prompt', () => {
    const prompt = buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      instructions: { file: 'AGENTS.md', content: 'Always use pnpm.', truncated: false },
    });
    expect(prompt).toContain('# Project instructions');
    expect(prompt).toContain('Loaded from AGENTS.md');
    expect(prompt).toContain('Always use pnpm.');

    const plain = buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      instructions: null,
    });
    expect(plain).not.toContain('# Project instructions');
  });
});

describe('collectProjectInstructions edge cases', () => {
  it('skips files whose content disappears after the 8KB cut', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-instr-blank-'));
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), `${' '.repeat(10_000)}real`);
    try {
      expect(collectProjectInstructions(workspace)).toBeNull();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
