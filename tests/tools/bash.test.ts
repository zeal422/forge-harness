import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bashTool,
  classifyBashCommand,
  isBlockedCommand,
  runBash,
  splitSubcommands,
  stripWrappers,
} from '@/lib/tools/bash';
import { ToolInputError } from '@/lib/tools/types';
import type { ToolContext } from '@/lib/tools/types';

let workspace: string;
let ctx: ToolContext;

function makeContext(signal = new AbortController().signal): ToolContext {
  return {
    sessionId: 'test',
    callId: `call-${Math.random().toString(36).slice(2)}`,
    toolCallInstanceId: 'call-1',
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal,
    todos: [],
    emit: () => undefined,
    setTodos: () => undefined,
    askUser: async () => '',
  };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bash-'));
  ctx = makeContext();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('bash tool', () => {
  it('runs a command and reports exit code and output', async () => {
    const result = await bashTool.execute({ command: 'echo hello && echo err >&2' }, ctx);
    expect(result.output).toContain('hello');
    expect(result.output).toContain('err');
    expect(result.output).toContain('exit code: 0');
    const data = result.data as { exitCode: number; durationMs: number; outputPath: string };
    expect(data.exitCode).toBe(0);
    expect(data.durationMs).toBeGreaterThanOrEqual(0);
    expect(fs.existsSync(data.outputPath)).toBe(true);
  });

  it('propagates non-zero exit codes', async () => {
    const result = await runBash({
      command: 'exit 3',
      workspace,
      signal: new AbortController().signal,
    });
    expect(result.exitCode).toBe(3);
  });

  it('times out long commands', async () => {
    const result = await runBash({
      command: 'sleep 5',
      workspace,
      timeoutMs: 1000,
      signal: new AbortController().signal,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
  }, 10_000);

  it('runs in a nested working directory', async () => {
    fs.mkdirSync(path.join(workspace, 'nested'));
    const result = await runBash({
      command: 'pwd | xargs basename',
      workspace,
      cwd: 'nested',
      signal: new AbortController().signal,
    });
    expect(result.stdout.trim()).toBe('nested');
  });

  it('refuses working directories outside the workspace', async () => {
    await expect(bashTool.execute({ command: 'pwd', cwd: '../' }, ctx)).rejects.toThrow(
      /outside the session workspace/,
    );
  });

  it('rejects schema violations', async () => {
    await expect(bashTool.execute({ command: '' }, ctx)).rejects.toThrow(ToolInputError);
    await expect(bashTool.execute({}, ctx)).rejects.toThrow(ToolInputError);
    await expect(bashTool.execute({ command: 'ls', timeoutMs: 100 }, ctx)).rejects.toThrow(
      ToolInputError,
    );
  });

  it('handles stderr-only truncation', async () => {
    const result = await runBash({
      command: 'node -e "process.stderr.write(\'e\'.repeat(250000))" ',
      workspace,
      signal: new AbortController().signal,
    });
    expect(result.truncated).toBe(true);
    expect(result.stderr.length).toBeLessThanOrEqual(200_000);
  }, 15_000);

  it('blocks dangerous and credential-reading commands', () => {
    expect(isBlockedCommand('cat ~/.env')).toMatch(/credentials/);
    expect(isBlockedCommand('cat data/.secret')).toMatch(/credentials/);
    expect(isBlockedCommand('cat data/.secret.backup')).toMatch(/credentials/);
    expect(isBlockedCommand('cat ".env"')).toMatch(/credentials/);
    expect(isBlockedCommand("cat 'certs/server.pem'")).toMatch(/credentials/);
    expect(isBlockedCommand('rm -rf /')).toMatch(/blocked/);
    expect(isBlockedCommand(':(){ :|:& };:')).toMatch(/Fork bomb/);
    expect(isBlockedCommand('cat /proc/self/environ')).toMatch(/environments/);
    expect(isBlockedCommand('ls -la')).toBeNull();
    expect(isBlockedCommand('mkfs.ext4 /dev/sda1')).toMatch(/Formatting/);
    expect(isBlockedCommand('dd if=/dev/zero of=/dev/sda')).toMatch(/block devices/);
    expect(isBlockedCommand('shutdown -h now')).toMatch(/Power commands/);
    expect(() => isBlockedCommand('echo hi')).not.toThrow();
  });

  it('does not throw on trailing separators, blank lines, or empty input', () => {
    expect(isBlockedCommand('echo hi;')).toBeNull();
    expect(isBlockedCommand('echo hi\n')).toBeNull();
    expect(isBlockedCommand('true &&')).toBeNull();
    expect(isBlockedCommand('')).toBeNull();
    expect(isBlockedCommand('   ')).toBeNull();
  });

  it('runs a command with a trailing separator', async () => {
    const result = await runBash({
      command: 'echo hi;',
      workspace,
      signal: new AbortController().signal,
    });
    expect(result.stdout).toContain('hi');
  });

  it('blocks dangerous commands before spawning', async () => {
    await expect(bashTool.execute({ command: 'cat ~/.env' }, ctx)).rejects.toThrow(/blocked/i);
  });

  it('truncates very large output but keeps a log file', async () => {
    const result = await runBash({
      command: 'node -e "process.stdout.write(\'x\'.repeat(300000))"',
      workspace,
      signal: new AbortController().signal,
    });
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(200_000);
    expect(result.outputPath).toBeTruthy();
    expect(fs.statSync(result.outputPath!).size).toBeGreaterThan(200_000);
  }, 15_000);

  it('throws when the command is aborted', async () => {
    const controller = new AbortController();
    const promise = runBash({
      command: 'sleep 10',
      workspace,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    await expect(promise).rejects.toThrow(/aborted by user/i);
  }, 10_000);
});

describe('bash tool extras', () => {
  it('rejects pre-aborted commands', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      bashTool.execute({ command: 'echo hi' }, makeContext(controller.signal)),
    ).rejects.toThrow(/aborted before the command started/i);
  });

  it('summarizes silent, timed-out and truncated commands', async () => {
    const silent = await bashTool.execute({ command: 'true' }, ctx);
    expect(silent.output).toContain('(no output)');
    const timedOut = await bashTool.execute({ command: 'sleep 2', timeoutMs: 1000 }, ctx);
    expect(timedOut.output).toContain('timed out');
    expect((timedOut.data as { exitCode: number }).exitCode).toBe(124);
    const truncated = await bashTool.execute(
      { command: 'node -e "process.stdout.write(\'t\'.repeat(300000))"' },
      ctx,
    );
    expect(truncated.output).toContain('output truncated');
  }, 20_000);

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const result = await bashTool.execute(
      { command: "trap '' TERM; sleep 5", timeoutMs: 1000 },
      ctx,
    );
    expect((result.data as { timedOut: boolean }).timedOut).toBe(true);
    expect((result.data as { exitCode: number }).exitCode).toBe(124);
  }, 10_000);

  it('accepts the cmd alias', async () => {
    const result = await bashTool.execute({ cmd: 'echo aliased' } as never, ctx);
    expect(result.output).toContain('aliased');
  });

  it('writes the full output log and reports its path', async () => {
    const result = await bashTool.execute({ command: 'echo custom' }, ctx);
    expect(result.output).toContain('full output:');
    const outputPath = (result.data as { outputPath: string }).outputPath;
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(fs.readFileSync(outputPath, 'utf8')).toContain('$ echo custom');
  });
});

describe('bash subcommand analysis', () => {
  it('splits compound commands on operators and newlines', () => {
    expect(splitSubcommands('ls && cat a.txt')).toEqual(['ls ', ' cat a.txt']);
    expect(splitSubcommands('a || b; c | d')).toEqual(['a ', ' b', ' c ', ' d']);
    expect(splitSubcommands('echo one\necho two')).toEqual(['echo one', 'echo two']);
    expect(splitSubcommands('git commit -m "fix && docs"')).toEqual([
      'git commit -m "fix && docs"',
    ]);
    expect(splitSubcommands("echo 'a;b' && ls")).toEqual(["echo 'a;b' ", ' ls']);
    expect(splitSubcommands('echo a\\;b')).toEqual(['echo a\\;b']);
    expect(splitSubcommands("echo $'a\\';b' && ls")).toEqual(["echo $'a\\';b' ", ' ls']);
    expect(splitSubcommands('echo hi # comment; ls')).toEqual(['echo hi ']);
    expect(splitSubcommands('cat x 2>&1 && ls')).toEqual(['cat x 2>&1 ', ' ls']);
    expect(splitSubcommands('echo hi # c\nls')).toEqual(['echo hi ', 'ls']);
    expect(splitSubcommands('cat .@(env|secret) && ls')).toEqual(['cat .@(env|secret) ', ' ls']);
    expect(splitSubcommands('echo x\\ #$(cat .env)')).toEqual(['echo x\\ #$(cat .env)']);
    expect(splitSubcommands('echo \\(#$(cat .env)')).toEqual(['echo \\(#$(cat .env)']);
    expect(splitSubcommands('wait &')).toEqual(['wait ', '']);
  });

  it('strips execution wrappers and env assignments', () => {
    expect(stripWrappers('timeout 30 curl example.com')).toBe('curl example.com');
    expect(stripWrappers('timeout --preserve-status 5s ls')).toBe('ls');
    expect(stripWrappers('nice -n 10 npm test')).toBe('npm test');
    expect(stripWrappers('nice npm test')).toBe('npm test');
    expect(stripWrappers('env CI=1 FOO=bar node script.js')).toBe('node script.js');
    expect(stripWrappers('nohup node server.js')).toBe('node server.js');
    expect(stripWrappers('command -v git')).toBe('-v git');
    expect(stripWrappers('exec ls')).toBe('ls');
    expect(stripWrappers('FOO=1 BAR=2 real-cmd')).toBe('real-cmd');
    expect(stripWrappers('   ')).toBe('');
    expect(stripWrappers('FOO=1')).toBe('FOO=1');
    expect(stripWrappers('timeout')).toBe('');
  });

  it('classifies git -C and bare git through the flag-stripping arms', () => {
    expect(classifyBashCommand('git -C sub status')).toBe('read');
    expect(classifyBashCommand('git')).toBe('execute');
  });

  it('classifies single read-only commands as read', () => {
    expect(classifyBashCommand('ls -la')).toBe('read');
    expect(classifyBashCommand('cat package.json')).toBe('read');
    expect(classifyBashCommand('grep -rn TODO src')).toBe('read');
    expect(classifyBashCommand('git status --short')).toBe('read');
    expect(classifyBashCommand('git log --oneline -5')).toBe('read');
    expect(classifyBashCommand('git branch')).toBe('read');
    expect(classifyBashCommand('git remote -v')).toBe('read');
    expect(classifyBashCommand('node --version')).toBe('read');
    expect(classifyBashCommand('npm --version')).toBe('read');
    expect(classifyBashCommand('bun --version')).toBe('read');
    expect(classifyBashCommand('bunx --version')).toBe('read');
    expect(classifyBashCommand('git --version')).toBe('read');
    expect(classifyBashCommand('/bin/ls')).toBe('read');
    expect(classifyBashCommand('')).toBe('execute');
  });

  it('classifies fully read-only compound commands as read', () => {
    expect(classifyBashCommand('ls && git status && cat README.md')).toBe('read');
    expect(classifyBashCommand('git status --short; git diff --stat')).toBe('read');
    expect(classifyBashCommand('echo hi && timeout 30 grep -rn x src')).toBe('read');
  });

  it('classifies anything mutating or ambiguous as execute', () => {
    expect(classifyBashCommand('ls > file.txt')).toBe('execute');
    expect(classifyBashCommand('cat a.txt && cat b.txt > out.txt')).toBe('execute');
    expect(classifyBashCommand('echo "quoted > redirect" && cat x')).toBe('read');
    expect(classifyBashCommand('git status && npm test')).toBe('execute');
    expect(classifyBashCommand('find . -name "*.ts"')).toBe('read');
    expect(classifyBashCommand('find . -name "*.ts" -delete')).toBe('execute');
    expect(classifyBashCommand('find . -name "*.ts" -exec rm {} \\;')).toBe('execute');
    expect(classifyBashCommand('git branch -D feature')).toBe('execute');
    expect(classifyBashCommand('git remote add origin url')).toBe('execute');
    expect(classifyBashCommand('git push')).toBe('execute');
    expect(classifyBashCommand('node script.js')).toBe('execute');
    expect(classifyBashCommand('rm -rf build')).toBe('execute');
    expect(classifyBashCommand('sudo ls')).toBe('execute');
    expect(classifyBashCommand("awk '{print $1}' file.txt")).toBe('execute');
    expect(classifyBashCommand('git status | wc -l')).toBe('read');
    expect(classifyBashCommand('echo $(cat secret)')).toBe('execute');
    expect(classifyBashCommand('cat foo <(bar)')).toBe('execute');
    expect(classifyBashCommand('env && ls')).toBe('execute');
  });

  it('exposes read-only classification through evaluateRisk', () => {
    expect(bashTool.evaluateRisk!({ command: 'ls && git status' })).toBe('read');
    expect(bashTool.evaluateRisk!({ command: 'npm install' })).toBe('execute');
    expect(bashTool.evaluateRisk!({})).toBe('execute');
    expect(bashTool.evaluateRisk!({ cmd: 'cat notes.md' })).toBe('read');
  });
});

describe('bash analysis edge cases', () => {
  it('keeps escaped quotes and operators inside double quotes intact', () => {
    expect(splitSubcommands('echo "say \\"hi\\" now" && ls')).toEqual([
      'echo "say \\"hi\\" now" ',
      ' ls',
    ]);
    expect(splitSubcommands('git commit -m "a && b" | tee log')).toEqual([
      'git commit -m "a && b" ',
      ' tee log',
    ]);
  });

  it('strips compact and repeated wrappers', () => {
    expect(stripWrappers('nice -n5 npm test')).toBe('npm test');
    expect(stripWrappers('timeout -k 5 10 curl example.com')).toBe('curl example.com');
    expect(classifyBashCommand('nice -n5 ls && nohup cat notes.md')).toBe('read');
    expect(classifyBashCommand('echo "$(rm -rf /)"')).toBe('execute');
    expect(classifyBashCommand('echo `cat secret`')).toBe('execute');
  });
});

describe('child environment', () => {
  it('does not inject NODE_ENV or host secrets into bash children', async () => {
    const previous = process.env.SECRET_TOKEN;
    process.env.SECRET_TOKEN = 'bash-host-secret-value';
    try {
      const result = await runBash({
        command: `printf 'NODE_ENV=%s CI=%s SECRET=%s' "${'$'}{NODE_ENV-unset}" "$CI" "${'$'}{SECRET_TOKEN-unset}"`,
        workspace,
        signal: new AbortController().signal,
      });
      expect(result.stdout).toContain('NODE_ENV=unset');
      expect(result.stdout).toContain('CI=1');
      expect(result.stdout).toContain('SECRET=unset');
      expect(result.stdout).not.toContain('bash-host-secret-value');
    } finally {
      if (previous === undefined) delete process.env.SECRET_TOKEN;
      else process.env.SECRET_TOKEN = previous;
    }
  });

  it('does not source login profile files into bash children', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-home-'));
    fs.writeFileSync(
      path.join(home, '.bash_profile'),
      'export NODE_ENV=test\nexport PROFILE_SECRET=profile-secret-value\n',
    );
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const result = await runBash({
        command: `printf 'NODE_ENV=%s SECRET=%s' "${'$'}{NODE_ENV-unset}" "${'$'}{PROFILE_SECRET-unset}"`,
        workspace,
        signal: new AbortController().signal,
      });
      expect(result.stdout).toContain('NODE_ENV=unset');
      expect(result.stdout).toContain('SECRET=unset');
      expect(result.stdout).not.toContain('profile-secret-value');
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('lets an inline NODE_ENV assignment reach the command', async () => {
    const result = await runBash({
      command: `NODE_ENV=production node -e "process.stdout.write(process.env.NODE_ENV ?? 'unset')"`,
      workspace,
      signal: new AbortController().signal,
    });
    expect(result.stdout.trim()).toBe('production');
  });
});

describe('runBash secret resolution', () => {
  it('falls back to shape redaction when the secrets getter throws', async () => {
    const result = await runBash({
      command: 'printf sk-ant-api03-abcdefghij1234567890',
      workspace,
      signal: new AbortController().signal,
      secrets: (() => {
        throw new Error('getter boom');
      }) as never,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('[redacted]');
    expect(result.stdout).not.toContain('sk-ant-');
    expect(result.outputPath).not.toBeNull();
  });

  it('skips non-string secret entries from the getter instead of throwing', async () => {
    const secret = 'elementsecretvalue1';
    const result = await runBash({
      command: `printf ${secret}`,
      workspace,
      signal: new AbortController().signal,
      secrets: (() => [null, undefined, 42, secret]) as never,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).toContain('[redacted]');
    expect(fs.readFileSync(result.outputPath!, 'utf8')).not.toContain(secret);
  });

  it('resolves a live secrets getter at redaction time', async () => {
    const secret = 'livesecretvalue123';
    let current: string[] = [];
    const timer = setTimeout(() => {
      current = [secret];
    }, 50);
    const result = await runBash({
      command: `sleep 0.3; printf ${secret}`,
      workspace,
      signal: new AbortController().signal,
      secrets: () => current,
    });
    clearTimeout(timer);
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).toContain('[redacted]');
    expect(fs.readFileSync(result.outputPath!, 'utf8')).not.toContain(secret);
  });
});

describe('unknown command handling', () => {
  it('propagates the shell command-not-found exit code', async () => {
    const result = await runBash({
      command: 'definitely-not-a-real-binary-xyz',
      workspace,
      signal: new AbortController().signal,
    });
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain('not found');
  });
});

describe('bash log placement under deployment defaults', () => {
  const KEYS = ['VERCEL', 'VERCEL_ENV', 'HARNESS_DATA', 'TMPDIR'] as const;

  async function withEnv<T>(
    overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const saved = KEYS.map((key) => ({
      key,
      value: process.env[key],
      present: key in process.env,
    }));
    try {
      for (const key of KEYS) {
        const next = overrides[key];
        if (next === undefined) delete process.env[key];
        else process.env[key] = next;
      }
      return await fn();
    } finally {
      for (const { key, value, present } of saved) {
        if (present) process.env[key] = value;
        else delete process.env[key];
      }
    }
  }

  it('honors ctx.dataDir from the bash tool under the predicate', async () => {
    const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bashlog-'));
    try {
      const customCtx = { ...makeContext(), dataDir: custom };
      await withEnv(
        { VERCEL: '1', VERCEL_ENV: 'production', HARNESS_DATA: undefined, TMPDIR: undefined },
        async () => {
          const result = await bashTool.execute({ command: 'echo seam-tool' }, customCtx);
          const data = result.data as { outputPath: string };
          expect(data.outputPath.startsWith(path.join(custom, 'outputs'))).toBe(true);
        },
      );
    } finally {
      fs.rmSync(custom, { recursive: true, force: true });
    }
  });

  it('honors the direct dataDir option under the predicate', async () => {
    const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bashlog-'));
    try {
      await withEnv(
        { VERCEL: '1', VERCEL_ENV: 'production', HARNESS_DATA: undefined, TMPDIR: undefined },
        async () => {
          const result = await runBash({
            command: 'echo seam-direct',
            workspace,
            signal: new AbortController().signal,
            dataDir: custom,
          });
          expect((result.outputPath ?? '').startsWith(path.join(custom, 'outputs'))).toBe(true);
        },
      );
    } finally {
      fs.rmSync(custom, { recursive: true, force: true });
    }
  });

  it('falls back to the tmpdir data root under the predicate', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bashroot-'));
    let written: string | undefined;
    try {
      await withEnv(
        { VERCEL: '1', VERCEL_ENV: 'production', HARNESS_DATA: undefined, TMPDIR: tmpRoot },
        async () => {
          const result = await runBash({
            command: 'echo seam-fallback',
            workspace,
            signal: new AbortController().signal,
          });
          written = result.outputPath ?? undefined;
          expect(written?.startsWith(path.join(tmpRoot, 'forge-data', 'outputs'))).toBe(true);
        },
      );
    } finally {
      if (written) fs.rmSync(written, { force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('runBash secret resolution', () => {
  it('falls back to shape-only redaction when the secret provider returns a non-array', async () => {
    const result = await runBash({
      command: 'echo password=hunter2hunter2',
      workspace,
      signal: new AbortController().signal,
      secrets: (() => 'not-an-array') as never,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('hunter2hunter2');
    expect(result.stdout).toContain('[redacted]');
  });
});
