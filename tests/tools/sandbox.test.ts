import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBwrapArgs,
  resolveSpawnTarget,
  resetSandboxProbeForTests,
  isNamespaceSandboxAvailable,
} from '@/lib/tools/sandbox';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sandbox-'));
  resetSandboxProbeForTests();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
  resetSandboxProbeForTests();
});

describe('buildBwrapArgs', () => {
  it('binds the filesystem read-only with the workspace writable', () => {
    const args = buildBwrapArgs({
      workspace,
      cwd: path.join(workspace, 'sub'),
      network: false,
    });
    expect(args[0]).toBe('--ro-bind');
    expect(args[1]).toBe('/');
    const bindIndex = args.indexOf('--bind');
    expect(args[bindIndex + 1]).toBe(workspace);
    expect(args[bindIndex + 2]).toBe(workspace);
    expect(args).toContain('--unshare-all');
    expect(args).not.toContain('--share-net');
    expect(args).toContain('--chdir');
    expect(args[args.length - 1]).toBe('PLACEHOLDER_COMMAND');
  });

  it('keeps the network when opted in', () => {
    const args = buildBwrapArgs({ workspace, cwd: workspace, network: true });
    expect(args).toContain('--share-net');
  });

  it('forces HOME into the sandbox so build caches stay inside', () => {
    const args = buildBwrapArgs({ workspace, cwd: workspace, network: false });
    const homeIndex = args.indexOf('--setenv');
    expect(args[homeIndex + 1]).toBe('HOME');
    expect(args[homeIndex + 2]).toBe(workspace);
  });
});

describe('resolveSpawnTarget', () => {
  const command = 'npm test';

  it('returns a plain bash spawn when no sandbox policy is set', () => {
    const target = resolveSpawnTarget({ command, workspace, cwd: workspace });
    expect(target.kind).toBe('bash');
    expect(target.bin).toBe('/bin/bash');
    expect(target.args).toEqual(['-lc', command]);
    expect(target.warning).toBeUndefined();
  });

  it('wraps the command with bwrap when the probe succeeds', () => {
    const target = resolveSpawnTarget(
      { command, workspace, cwd: workspace, sandbox: { network: false } },
      () => true,
    );
    expect(target.kind).toBe('bwrap');
    expect(target.bin).toBe('bwrap');
    expect(target.args[target.args.length - 1]).toBe(command);
    expect(target.args).toContain('--unshare-all');
    expect(target.warning).toBeUndefined();
  });

  it('falls back to plain bash with an explicit warning when bwrap is missing', () => {
    const target = resolveSpawnTarget(
      { command, workspace, cwd: workspace, sandbox: { network: false } },
      () => false,
    );
    expect(target.kind).toBe('bash');
    expect(target.args).toEqual(['-lc', command]);
    expect(target.warning).toContain('bubblewrap is unavailable');
    expect(target.warning).toContain('software sandbox');
  });

  it('skips the probe entirely under the Vercel predicate', () => {
    const saved = {
      VERCEL: process.env.VERCEL,
      VERCEL_ENV: process.env.VERCEL_ENV,
    };
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    try {
      let called = false;
      const target = resolveSpawnTarget(
        { command, workspace, cwd: workspace, sandbox: { network: false } },
        () => {
          called = true;
          return true;
        },
      );
      expect(called).toBe(false);
      expect(target.kind).toBe('bash');
      expect(target.warning).toContain('software sandbox');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('still substitutes the command when falling back', () => {
    const target = resolveSpawnTarget(
      { command, workspace, cwd: workspace, sandbox: { network: true } },
      () => false,
    );
    expect(target.args).toEqual(['-lc', command]);
  });
});

describe('probe caching', () => {
  it('answers with the same verdict on repeated calls (cached probe)', () => {
    // The real probe runs at most once against this host (which typically has
    // no bwrap in CI); subsequent calls reuse the cached answer.
    const first = isNamespaceSandboxAvailable(workspace);
    const second = isNamespaceSandboxAvailable(workspace);
    expect(second).toBe(first);
    expect(typeof first).toBe('boolean');
  });

  it('falls back to a default PATH when the environment has none', () => {
    const originalPath = process.env.PATH;
    delete process.env.PATH;
    try {
      resetSandboxProbeForTests();
      expect(typeof isNamespaceSandboxAvailable(workspace)).toBe('boolean');
    } finally {
      if (originalPath !== undefined) process.env.PATH = originalPath;
      resetSandboxProbeForTests();
    }
  });
});
