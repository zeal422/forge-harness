import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const spawnMode = vi.hoisted(() => ({ mode: 'plain' as 'plain' | 'warning' | 'badbin' }));

vi.mock('@/lib/tools/sandbox', () => ({
  resolveSpawnTarget: (options: { command: string }) => {
    if (spawnMode.mode === 'badbin') {
      return { kind: 'bash', bin: '/nonexistent/forge-nope', args: [] };
    }
    const target = { kind: 'bash' as const, bin: '/bin/bash', args: ['-lc', options.command] };
    return spawnMode.mode === 'warning' ? { ...target, warning: 'fake sandbox warning' } : target;
  },
}));

import { runBash, summarize, type BashRunResult } from '@/lib/tools/bash-run';

let workspace: string;

beforeEach(() => {
  spawnMode.mode = 'plain';
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bash-branch-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('runBash fallback arms', () => {
  it('prepends the spawn-target warning to stderr', async () => {
    spawnMode.mode = 'warning';
    const result = await runBash({
      command: 'echo hi',
      workspace,
      signal: new AbortController().signal,
      outputPath: null,
    });
    expect(result.stderr).toContain('fake sandbox warning');
    expect(result.stdout).toContain('hi');
  });

  it('reports a spawn failure and guards kill on the missing pid', async () => {
    spawnMode.mode = 'badbin';
    const controller = new AbortController();
    const promise = runBash({
      command: 'true',
      workspace,
      signal: controller.signal,
      outputPath: null,
    });
    controller.abort();
    await expect(promise).rejects.toThrow(/aborted by user/);
  });

  it('maps a spawn failure without abort or timeout to exit code 1', async () => {
    spawnMode.mode = 'badbin';
    const result = await runBash({
      command: 'true',
      workspace,
      signal: new AbortController().signal,
      outputPath: null,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('[spawn error]');
  });

  it('keeps the scheduled force-kill when kill fires twice', async () => {
    const controller = new AbortController();
    const promise = runBash({
      command: "trap '' TERM; sleep 10",
      workspace,
      timeoutMs: 300,
      signal: controller.signal,
      outputPath: null,
    });
    setTimeout(() => controller.abort(), 100);
    await expect(promise).rejects.toThrow(/aborted by user/);
  }, 10_000);

  it('omits the output path note when there is no log file', () => {
    const result: BashRunResult = {
      command: 'true',
      cwd: workspace,
      exitCode: 0,
      timedOut: false,
      truncated: false,
      durationMs: 1,
      stdout: '',
      stderr: '',
      outputPath: null,
    };
    expect(summarize(result)).not.toContain('full output');
  });
});
