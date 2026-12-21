import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grepTool } from '@/lib/tools/search';
import type { ToolContext } from '@/lib/tools/types';

let workspace: string;
let target: string;
let ctx: ToolContext;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-searchfd-'));
  target = path.join(workspace, 'target.txt');
  fs.writeFileSync(target, 'needle here\n');
  ctx = {
    sessionId: 'test',
    callId: 'call',
    toolCallInstanceId: 'call',
    workspace,
    dataDir: path.join(workspace, '.data'),
    signal: new AbortController().signal,
    todos: [],
    emit: () => undefined,
    setTodos: () => undefined,
    askUser: async () => '',
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function spoofIno(stat: fs.Stats): fs.Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
    ino: stat.ino + 999,
  });
}

describe('grep descriptor-bound reads', () => {
  it('rejects when the opened inode differs from the pre-open stat', async () => {
    const originalStat = fs.statSync;
    let calls = 0;
    vi.spyOn(fs, 'statSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      const real = (originalStat as (...a: unknown[]) => fs.Stats)(p, ...rest);
      if (String(p) === target) {
        calls += 1;
        if (calls >= 2) return spoofIno(real);
      }
      return real;
    }) as never);
    const result = await grepTool.execute({ pattern: 'needle', path: 'target.txt' }, ctx);
    expect(result.output).toContain('0 matches');
    expect(result.output).not.toContain('needle here');
  });

  it('rejects when the resolved target is outside the workspace', async () => {
    const originalRealpath = fs.realpathSync;
    let calls = 0;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p) === target) {
        calls += 1;
        if (calls >= 3) return '/outside-workspace/target.txt';
      }
      return (originalRealpath as (...a: unknown[]) => string)(p, ...rest);
    }) as never);
    const result = await grepTool.execute({ pattern: 'needle', path: 'target.txt' }, ctx);
    expect(result.output).toContain('0 matches');
    expect(result.output).not.toContain('needle here');
  });

  it('still searches when procfs is unavailable and re-resolution agrees', async () => {
    const originalReadlink = fs.readlinkSync;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p).startsWith('/proc/self/fd/')) {
        throw Object.assign(new Error('enoent'), { code: 'ENOENT' });
      }
      return (originalReadlink as (...a: unknown[]) => string)(p, ...rest);
    }) as never);
    const result = await grepTool.execute({ pattern: 'needle', path: 'target.txt' }, ctx);
    expect(result.output).toContain('needle here');
  });

  it('rejects without procfs when re-resolution changes after open', async () => {
    const originalReadlink = fs.readlinkSync;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p).startsWith('/proc/self/fd/')) {
        throw Object.assign(new Error('enoent'), { code: 'ENOENT' });
      }
      return (originalReadlink as (...a: unknown[]) => string)(p, ...rest);
    }) as never);
    const originalRealpath = fs.realpathSync;
    let calls = 0;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (String(p) === target) {
        calls += 1;
        if (calls >= 4) return '/outside-workspace/target.txt';
      }
      return (originalRealpath as (...a: unknown[]) => string)(p, ...rest);
    }) as never);
    const result = await grepTool.execute({ pattern: 'needle', path: 'target.txt' }, ctx);
    expect(result.output).toContain('0 matches');
    expect(result.output).not.toContain('needle here');
  });
});
