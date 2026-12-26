import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_INSTRUCTION_BYTES,
  MAX_LESSONS_BYTES,
  buildSystemPrompt,
  collectGitInfo,
  collectProjectInstructions,
} from '@/lib/agent/prompts';
import { getTool, getToolsForRun, toolIndexForPrompt } from '@/lib/tools/registry';
import { systemContent } from '@/lib/agent/run-setup';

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
    expect(info.status?.some((line) => line.includes('dirty.txt'))).toBe(true);
    expect(info.recentCommits?.[0]).toContain('first commit');
  });
  it('reports a detached HEAD checkout as branch null', () => {
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: repo });
    const info = collectGitInfo(repo);
    expect(info).toMatchObject({ isRepo: true, branch: null });
    const prompt = buildSystemPrompt({
      workspace: repo,
      mode: 'auto',
      todos: [],
      model: 'm',
      toolIndex: '',
    });
    expect(prompt).toContain('detached HEAD');
    execFileSync('git', ['checkout', '-'], { cwd: repo });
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
    expect(info.recentCommits?.[0]).toContain('init');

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

  it('does not forward host secrets to the git child', () => {
    // The space in the prefix proves the redirection target below is
    // quoted as one filename; ordinary temp paths keep working too.
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge git shim-'));
    const logPath = path.join(shimDir, 'env.log');
    const quotedLogPath = `'${logPath.replaceAll("'", "'\\''")}'`;
    const script = [
      '#!/bin/sh',
      `env >> ${quotedLogPath}`,
      'case "$1" in',
      "  rev-parse) printf 'main\\n' ;;",
      "  status) printf ' M dirty.txt\\n' ;;",
      `  log) printf 'abc123 first commit\\n' ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(shimDir, 'git'), script);
    fs.chmodSync(path.join(shimDir, 'git'), 0o755);
    try {
      const info = collectGitInfo(shimDir, {
        PATH: `${shimDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: os.homedir(),
        SECRET_TOKEN: 'git-host-secret-value',
      });
      expect(info).toMatchObject({
        isRepo: true,
        branch: 'main',
        status: ['M dirty.txt'],
        recentCommits: ['abc123 first commit'],
      });
      const recorded = fs.readFileSync(logPath, 'utf8');
      expect(recorded).toContain('GIT_TERMINAL_PROMPT=0');
      expect(recorded).not.toContain('SECRET_TOKEN');
      expect(recorded).not.toContain('git-host-secret-value');
    } finally {
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  });

  it('marks status unavailable when git status fails but log succeeds', () => {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge git shim-'));
    const script = [
      '#!/bin/sh',
      'case "$1" in',
      "  rev-parse) printf 'main\\n' ;;",
      '  status) exit 3 ;;',
      "  log) printf 'abc123 first commit\\n' ;;",
      'esac',
      'exit 0',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(shimDir, 'git'), script);
    fs.chmodSync(path.join(shimDir, 'git'), 0o755);
    try {
      const info = collectGitInfo(shimDir, {
        PATH: `${shimDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: os.homedir(),
      });
      expect(info.isRepo).toBe(true);
      expect(info.branch).toBe('main');
      expect(info.status).toBeNull();
      expect(info.recentCommits).toEqual(['abc123 first commit']);
      const prompt = buildSystemPrompt({
        workspace: shimDir,
        mode: 'auto',
        todos: [],
        model: 'm',
        toolIndex: '',
        git: info,
      });
      expect(prompt).toContain('(unavailable)');
      expect(prompt).not.toContain('(clean)');
    } finally {
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  });

  it('marks commits unavailable when git log fails but status succeeds', () => {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge git shim-'));
    const script = [
      '#!/bin/sh',
      'case "$1" in',
      "  rev-parse) printf 'main\\n' ;;",
      "  status) printf ' M dirty.txt\\n' ;;",
      '  log) exit 4 ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(shimDir, 'git'), script);
    fs.chmodSync(path.join(shimDir, 'git'), 0o755);
    try {
      const info = collectGitInfo(shimDir, {
        PATH: `${shimDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: os.homedir(),
      });
      expect(info.isRepo).toBe(true);
      expect(info.branch).toBe('main');
      expect(info.status).toEqual(['M dirty.txt']);
      expect(info.recentCommits).toBeNull();
      const prompt = buildSystemPrompt({
        workspace: shimDir,
        mode: 'auto',
        todos: [],
        model: 'm',
        toolIndex: '',
        git: info,
      });
      expect(prompt).toContain('(unavailable)');
      expect(prompt).not.toContain('(none)');
    } finally {
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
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
    expect(prompt).toContain(`truncated to ${MAX_INSTRUCTION_BYTES / 1024}KB`);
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

  it('truncates oversized files to the instruction cap', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'a'.repeat(40_000));
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.truncated).toBe(true);
    expect(Buffer.byteLength(instructions.content, 'utf8')).toBeLessThanOrEqual(
      MAX_INSTRUCTION_BYTES,
    );
  });

  it('loads instruction files between the old and new caps untruncated', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'a'.repeat(12_000));
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.truncated).toBe(false);
    expect(instructions.content.length).toBe(12_000);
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
  it('returns the read result even when closeSync throws', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'close failure guidance');
    vi.spyOn(fs, 'closeSync').mockImplementation(() => {
      throw new Error('x');
    });
    try {
      expect(collectProjectInstructions(workspace)?.content).toBe('close failure guidance');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('loads LESSONS.md alongside the instruction file', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Agents\nUse pnpm.');
    fs.writeFileSync(path.join(workspace, 'LESSONS.md'), '## WAL order\nBusy timeout first.');
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions).toMatchObject({ file: 'AGENTS.md', content: '# Agents\nUse pnpm.' });
    expect(instructions.lessons).toEqual({
      content: '## WAL order\nBusy timeout first.',
      truncated: false,
    });
  });

  it('loads LESSONS.md when no instruction file exists', () => {
    fs.writeFileSync(path.join(workspace, 'LESSONS.md'), '## WAL order\nBusy timeout first.');
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.file).toBeNull();
    expect(instructions.content).toBe('');
    expect(instructions.lessons).toEqual({
      content: '## WAL order\nBusy timeout first.',
      truncated: false,
    });
  });

  it('ignores an empty LESSONS.md', () => {
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Agents\nUse pnpm.');
    fs.writeFileSync(path.join(workspace, 'LESSONS.md'), '   ');
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.file).toBe('AGENTS.md');
    expect(instructions.lessons).toBeNull();
  });

  it('keeps the newest entries when LESSONS.md exceeds its cap', () => {
    const body = `## oldest-entry\n${'x'.repeat(20_000)}\n## newest-entry\nnewest tail`;
    fs.writeFileSync(path.join(workspace, 'LESSONS.md'), body);
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.lessons?.truncated).toBe(true);
    expect(Buffer.byteLength(instructions.lessons?.content ?? '', 'utf8')).toBeLessThanOrEqual(
      MAX_LESSONS_BYTES,
    );
    expect(instructions.lessons?.content).toContain('newest-entry');
    expect(instructions.lessons?.content).toContain('newest tail');
    expect(instructions.lessons?.content).not.toContain('oldest-entry');
  });

  it('keeps the first line when the lessons tail cut lands on a boundary', () => {
    // Prefix ends with a newline and the tail segment is exactly one cap
    // long, so the cut starts at the first character of `boundary-line`.
    const tail = `boundary-line\n${'z'.repeat(MAX_LESSONS_BYTES - 'boundary-line\n'.length)}`;
    fs.writeFileSync(path.join(workspace, 'LESSONS.md'), `${'a'.repeat(100)}\n${tail}`);
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.lessons?.truncated).toBe(true);
    expect(instructions.lessons?.content).toContain('boundary-line');
  });

  it('never requests reads above the cap or whole-file reads across the size matrix', () => {
    const readSpy = vi.spyOn(fs, 'readSync');
    const wholeFileSpy = vi.spyOn(fs, 'readFileSync');
    try {
      for (const size of [
        MAX_INSTRUCTION_BYTES - 1,
        MAX_INSTRUCTION_BYTES,
        MAX_INSTRUCTION_BYTES + 1,
        40_000,
      ]) {
        fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'a'.repeat(size));
        readSpy.mockClear();
        wholeFileSpy.mockClear();
        const instructions = collectProjectInstructions(workspace)!;
        expect(instructions.truncated, `size ${size}`).toBe(size > MAX_INSTRUCTION_BYTES);
        for (const call of readSpy.mock.calls as unknown as Array<unknown[]>) {
          expect(call[3] as number, `size ${size}`).toBeLessThanOrEqual(MAX_INSTRUCTION_BYTES);
        }
        expect(wholeFileSpy).not.toHaveBeenCalled();
      }
      for (const size of [
        MAX_LESSONS_BYTES - 1,
        MAX_LESSONS_BYTES,
        MAX_LESSONS_BYTES + 1,
        40_000,
      ]) {
        fs.rmSync(path.join(workspace, 'AGENTS.md'), { force: true });
        const body = `head\n${'b'.repeat(size)}\n## tail-end`;
        fs.writeFileSync(path.join(workspace, 'LESSONS.md'), body);
        readSpy.mockClear();
        wholeFileSpy.mockClear();
        const instructions = collectProjectInstructions(workspace)!;
        expect(instructions.lessons?.truncated, `size ${size}`).toBe(
          Buffer.byteLength(body, 'utf8') > MAX_LESSONS_BYTES,
        );
        for (const call of readSpy.mock.calls as unknown as Array<unknown[]>) {
          expect(call[3] as number, `size ${size}`).toBeLessThanOrEqual(MAX_LESSONS_BYTES);
        }
        expect(wholeFileSpy).not.toHaveBeenCalled();
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('takes the truncation path when the file grows after the size check', () => {
    const file = path.join(workspace, 'AGENTS.md');
    fs.writeFileSync(file, 'a'.repeat(100));
    const realFstat = fs.fstatSync;
    const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      fs.appendFileSync(file, 'b'.repeat(MAX_INSTRUCTION_BYTES));
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.truncated).toBe(true);
      expect(Buffer.byteLength(instructions.content, 'utf8')).toBeLessThanOrEqual(
        MAX_INSTRUCTION_BYTES,
      );
      const readSpy = vi.mocked(fs.readSync);
      void readSpy;
      void fstatSpy;
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('includes appends after the size check in the lessons tail', () => {
    const file = path.join(workspace, 'LESSONS.md');
    fs.writeFileSync(file, `start\n${'c'.repeat(9_000)}`);
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      fs.appendFileSync(file, '\n## appended-tail-marker');
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.lessons?.content).toContain('appended-tail-marker');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('returns the shrunk content when the lessons file shrinks after the size check', () => {
    const file = path.join(workspace, 'LESSONS.md');
    fs.writeFileSync(file, `start\n${'d'.repeat(9_000)}`);
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      fs.writeFileSync(file, 'small tail content');
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.lessons?.truncated).toBe(false);
      expect(instructions.lessons?.content).toBe('small tail content');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('returns null without blocking when the instruction file is a FIFO', (ctx) => {
    try {
      execFileSync('mkfifo', [path.join(workspace, 'AGENTS.md')]);
    } catch {
      ctx.skip('mkfifo is not available on this platform.');
    }
    expect(collectProjectInstructions(workspace)).toBeNull();
  });

  it('reads from the opened descriptor after the path is replaced', () => {
    const file = path.join(workspace, 'AGENTS.md');
    fs.writeFileSync(file, 'original descriptor content');
    const replacement = path.join(workspace, 'replacement.txt');
    fs.writeFileSync(replacement, 'replaced path content');
    const realFstat = fs.fstatSync;
    const readSpy = vi.spyOn(fs, 'readSync');
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      // Swap the path to a different inode after the descriptor is open:
      // bounded reads must still come from the original descriptor.
      fs.renameSync(replacement, file);
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.content).toBe('original descriptor content');
      expect(instructions.truncated).toBe(false);
      for (const call of readSpy.mock.calls as unknown as Array<unknown[]>) {
        expect(call[3] as number).toBeLessThanOrEqual(MAX_INSTRUCTION_BYTES);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('returns the shrunk head content untruncated when AGENTS.md shrinks after the size check', () => {
    const file = path.join(workspace, 'AGENTS.md');
    fs.writeFileSync(file, 'a'.repeat(MAX_INSTRUCTION_BYTES + 100));
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      fs.writeFileSync(file, 'small head content');
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.content).toBe('small head content');
      expect(instructions.truncated).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('retries the tail read when LESSONS.md shrinks after the second size check', () => {
    const file = path.join(workspace, 'LESSONS.md');
    fs.writeFileSync(file, `start\n${'e'.repeat(9_000)}`);
    const realFstat = fs.fstatSync;
    let fstatCalls = 0;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      fstatCalls += 1;
      const stat = realFstat.call(fs, fd);
      if (fstatCalls === 2) {
        // The refreshed size is computed from the pre-shrink stat, then
        // the shrink lands before the positional reads at the tail.
        fs.writeFileSync(file, 'new smaller tail content');
      }
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.lessons?.content).toBe('new smaller tail content');
      expect(instructions.lessons?.truncated).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('returns an exact-cap head file untruncated when it shrinks to the cap', () => {
    const file = path.join(workspace, 'AGENTS.md');
    fs.writeFileSync(file, 'a'.repeat(MAX_INSTRUCTION_BYTES + 100));
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      fs.writeFileSync(file, 'b'.repeat(MAX_INSTRUCTION_BYTES));
      return stat;
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.truncated).toBe(false);
      expect(Buffer.byteLength(instructions.content, 'utf8')).toBe(MAX_INSTRUCTION_BYTES);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('retries the tail when the file regrows past the cap after shrinking', () => {
    const file = path.join(workspace, 'LESSONS.md');
    fs.writeFileSync(file, `start\n${'e'.repeat(9_000)}`);
    const realFstat = fs.fstatSync;
    let fstatCalls = 0;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      fstatCalls += 1;
      if (fstatCalls === 2) {
        // Shrink below the cap, stat the shrunk file, then regrow past
        // the cap before the read: the retry must compute a bounded tail.
        fs.writeFileSync(file, 'small');
        const stat = realFstat.call(fs, fd);
        fs.writeFileSync(file, `grown-start\n${'g'.repeat(9_000)}\n## grown-tail-marker`);
        return stat;
      }
      return realFstat.call(fs, fd);
    }) as typeof fs.fstatSync);
    try {
      const instructions = collectProjectInstructions(workspace)!;
      expect(instructions.lessons?.truncated).toBe(true);
      expect(instructions.lessons?.content).toContain('grown-tail-marker');
      expect(Buffer.byteLength(instructions.lessons?.content ?? '', 'utf8')).toBeLessThanOrEqual(
        MAX_LESSONS_BYTES,
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('keeps the whole tail when it contains no newline to discard to', () => {
    fs.writeFileSync(path.join(workspace, 'LESSONS.md'), 'x'.repeat(9000));
    const instructions = collectProjectInstructions(workspace)!;
    expect(instructions.lessons?.truncated).toBe(true);
    expect(instructions.lessons!.content).toBe('x'.repeat(MAX_LESSONS_BYTES));
  });

  it('ignores a lessons tail that is blank after the cap', () => {
    fs.writeFileSync(path.join(workspace, 'LESSONS.md'), `${'a'.repeat(99)}\n${' '.repeat(9900)}`);
    const instructions = collectProjectInstructions(workspace);
    expect(instructions).toBeNull();
  });

  it('lists custom agents through the run-setup system content mapper', () => {
    const prompt = systemContent({
      deps: {
        sessionId: 's1',
        prompt: 'go',
        llm: { stream: async function* () {} } as never,
        model: 'test-model',
        permissionMode: 'auto',
        workspace,
        dataDir: workspace,
        signal: new AbortController().signal,
        emit: () => undefined,
        requestApproval: async () => ({ decision: 'allow' }),
        askUser: async () => '',
        agents: [
          { name: 'reviewer', description: 'Reviews diffs', instructions: 'Review carefully.' },
        ] as never,
      },
      toolIndex: '',
      git: { isRepo: false, branch: null, status: [], recentCommits: [] },
      instructions: null,
      todos: [],
    });
    expect(prompt).toContain('- reviewer: Reviews diffs');
  });

  it('omits the project instructions block for an empty instructions object', () => {
    const prompt = buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      instructions: { file: null, content: '', truncated: false, lessons: null },
    });
    expect(prompt).not.toContain('# Project instructions');
  });

  it('injects the lessons block into the system prompt', () => {
    const prompt = buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      instructions: {
        file: 'AGENTS.md',
        content: 'Always use pnpm.',
        truncated: false,
        lessons: { content: 'Busy timeout before WAL.', truncated: false },
      },
    });
    expect(prompt).toContain('## Lessons learned (LESSONS.md)');
    expect(prompt).toContain('Busy timeout before WAL.');

    const lessonsOnly = buildSystemPrompt({
      workspace,
      mode: 'default',
      todos: [],
      model: 'm',
      toolIndex: '',
      instructions: {
        file: null,
        content: '',
        truncated: false,
        lessons: { content: 'Busy timeout before WAL.', truncated: true },
      },
    });
    expect(lessonsOnly).toContain('No instruction file was found');
    expect(lessonsOnly).toContain(
      `## Lessons learned (LESSONS.md, truncated to ${MAX_LESSONS_BYTES / 1024}KB, newest entries kept)`,
    );
    expect(lessonsOnly).not.toContain('Loaded from');
  });
});

describe('collectProjectInstructions edge cases', () => {
  it('refuses an instruction file that symlinks outside the workspace', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-instr-symlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-instr-outside-'));
    const outsideFile = path.join(outside, 'AGENTS.md');
    fs.writeFileSync(outsideFile, 'outside guidance');
    fs.symlinkSync(outsideFile, path.join(workspace, 'AGENTS.md'));
    try {
      expect(collectProjectInstructions(workspace)).toBeNull();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('still loads an instruction file symlinked inside the workspace', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-instr-inside-'));
    const realFile = path.join(workspace, 'real-agents.md');
    fs.writeFileSync(realFile, 'inside guidance');
    fs.symlinkSync(realFile, path.join(workspace, 'AGENTS.md'));
    try {
      expect(collectProjectInstructions(workspace)).toMatchObject({
        file: 'AGENTS.md',
        content: 'inside guidance',
      });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('skips files whose content disappears after the 16KB cut', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-instr-blank-'));
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), `${' '.repeat(20_000)}real`);
    try {
      expect(collectProjectInstructions(workspace)).toBeNull();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
