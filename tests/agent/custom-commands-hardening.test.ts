import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMMANDS_DIRNAME,
  MAX_COMMAND_BYTES,
  MAX_COMMAND_DIAGNOSTICS,
  MAX_COMMAND_DISCOVERY_ENTRIES,
  loadWorkspaceCommands,
} from '@/lib/agent/custom-commands';
import { procfsAvailable } from '../helpers/procfs';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-commands-hard-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeCommand(name: string, body = 'hardening body marker'): string {
  const dir = path.join(workspace, '.forge', 'commands');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, `---\ndescription: Command ${name}\n---\n\n${body}\n`, 'utf8');
  return file;
}

function mockNoProcfs(): void {
  vi.spyOn(fs, 'readlinkSync').mockImplementation((() => {
    const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    throw error;
  }) as typeof fs.readlinkSync);
}

describe('custom command discovery without readable procfs', () => {
  it('rejects a valid command when procfs is unreadable at read time', () => {
    writeCommand('deploy', 'secret template marker');
    mockNoProcfs();
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain(
      'commands directory requires readable /proc/self/fd to verify the directory.',
    );
    expect(JSON.stringify({ commands, errors })).not.toContain('secret template marker');
  });
});

describe.skipIf(!procfsAvailable)('descriptor-bound command read', () => {
  it('rejects when the file grows past the cap during the bounded read', () => {
    const file = writeCommand('late-growth');
    const realFstat = fs.fstatSync;
    let appended = false;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      // Only the file descriptor grows the file; the pinned directory
      // descriptor is fstat-ed first and must stay untouched.
      if (stat.isFile() && !appended) {
        appended = true;
        fs.appendFileSync(file, 'y'.repeat(MAX_COMMAND_BYTES));
      }
      return stat;
    }) as typeof fs.fstatSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain(`exceeds the ${MAX_COMMAND_BYTES} byte limit`);
  });

  it('rejects an inode swap between stat and open', () => {
    writeCommand('swap-target');
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      if (stat.isFile()) Object.defineProperty(stat, 'ino', { value: Number(stat.ino) + 1 });
      return stat;
    }) as typeof fs.fstatSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('changed on disk during load');
  });

  it('rejects a parent swap proven by an outside descriptor link', () => {
    writeCommand('parent-swap', 'outside template marker');
    const realReadlink = fs.readlinkSync;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: fs.PathLike) => {
      const value = realReadlink.call(fs, target) as string;
      if (value.endsWith(path.join('.forge', 'commands', 'parent-swap.md'))) {
        return '/tmp/elsewhere/parent-swap.md';
      }
      return value;
    }) as typeof fs.readlinkSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('resolves outside the commands directory');
    expect(JSON.stringify({ commands, errors })).not.toContain('outside template marker');
  });

  it('rejects a deleted-marked descriptor link', () => {
    const file = writeCommand('deleted-link');
    const expected = fs.realpathSync(file);
    const realReadlink = fs.readlinkSync;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: fs.PathLike) => {
      const value = realReadlink.call(fs, target) as string;
      return value === expected ? `${expected} (deleted)` : value;
    }) as typeof fs.readlinkSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('resolves outside the commands directory');
  });

  it('rejects when the file cannot be resolved at read time', () => {
    writeCommand('unresolvable');
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith('.md')) {
        const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('could not be resolved inside the commands directory');
  });

  it('rejects when the file resolves outside the commands directory', () => {
    writeCommand('escaping', 'escaping marker');
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith('.md')) return '/tmp/forge-outside-cmds/escaping.md';
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('resolves outside the commands directory');
    expect(JSON.stringify({ commands, errors })).not.toContain('escaping marker');
  });

  it('rejects when the command file cannot be opened safely', () => {
    writeCommand('unopenable');
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target).endsWith('.md')) throw new Error('EACCES: permission denied');
      return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
    }) as typeof fs.openSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('could not be opened safely');
  });

  it('rejects when the opened descriptor is not a regular file', () => {
    writeCommand('dir-swap');
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      if (!stat.isFile()) return stat;
      const dirFd = fs.openSync(workspace, fs.constants.O_RDONLY);
      try {
        return realFstat.call(fs, dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    }) as typeof fs.fstatSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('is not a regular file');
  });

  it('rejects when the opened descriptor exceeds the cap', () => {
    writeCommand('fat-stat');
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      if (stat.isFile()) {
        Object.defineProperty(stat, 'size', { value: MAX_COMMAND_BYTES + 1 });
      }
      return stat;
    }) as typeof fs.fstatSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain(`exceeds the ${MAX_COMMAND_BYTES} byte limit`);
  });

  it('rejects when the bounded read fails', () => {
    writeCommand('read-fails');
    vi.spyOn(fs, 'readSync').mockImplementationOnce((() => {
      throw new Error('EIO: read boom');
    }) as typeof fs.readSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('could not be read');
  });

  it('rejects a commands directory whose descriptor stat no longer matches', () => {
    writeCommand('deploy', 'dir swap marker');
    const realFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const stat = realFstat.call(fs, fd);
      if (stat.isDirectory()) {
        Object.defineProperty(stat, 'ino', { value: Number(stat.ino) + 1 });
      }
      return stat;
    }) as typeof fs.fstatSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('commands directory changed on disk during load');
    expect(JSON.stringify({ commands, errors })).not.toContain('dir swap marker');
  });

  it('rejects a commands directory whose descriptor link resolves elsewhere', () => {
    writeCommand('deploy', 'dir link marker');
    const realReadlink = fs.readlinkSync;
    let calls = 0;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: fs.PathLike) => {
      calls += 1;
      if (calls === 1) return '/tmp/elsewhere/commands';
      return realReadlink.call(fs, target);
    }) as typeof fs.readlinkSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('commands directory resolves outside the workspace');
    expect(JSON.stringify({ commands, errors })).not.toContain('dir link marker');
  });

  it('bounds discovery work, diagnostics, and file opens past the entry budget', () => {
    const dir = path.join(workspace, COMMANDS_DIRNAME);
    fs.mkdirSync(dir, { recursive: true });
    const total = MAX_COMMAND_DISCOVERY_ENTRIES + 10;
    for (let index = 0; index < total; index += 1) {
      fs.writeFileSync(
        path.join(dir, `cmd-${String(index).padStart(3, '0')}.md`),
        '---\nname: No description\n---\n\nBody without a description.\n',
        'utf8',
      );
    }
    const realOpen = fs.openSync;
    let fileOpens = 0;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target).endsWith('.md')) fileOpens += 1;
      return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
    }) as typeof fs.openSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.length).toBeLessThanOrEqual(MAX_COMMAND_DIAGNOSTICS + 1);
    expect(errors.join('\n')).toContain('discovery budget');
    expect(errors.join('\n')).toContain('omitted after reaching the');
    expect(fileOpens).toBeGreaterThan(0);
    expect(fileOpens).toBeLessThanOrEqual(MAX_COMMAND_DISCOVERY_ENTRIES);
  });

  function seedNoDescriptionFiles(count: number): void {
    const dir = path.join(workspace, COMMANDS_DIRNAME);
    fs.mkdirSync(dir, { recursive: true });
    for (let index = 0; index < count; index += 1) {
      fs.writeFileSync(
        path.join(dir, `cmd-${String(index).padStart(3, '0')}.md`),
        '---\nname: No description\n---\n\nBody without a description.\n',
        'utf8',
      );
    }
  }

  function countFileOpens(): () => number {
    const realOpen = fs.openSync;
    let fileOpens = 0;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target).endsWith('.md')) fileOpens += 1;
      return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
    }) as typeof fs.openSync);
    return () => fileOpens;
  }

  it('processes exactly the discovery budget without a truncation diagnostic', () => {
    seedNoDescriptionFiles(MAX_COMMAND_DISCOVERY_ENTRIES);
    const fileOpens = countFileOpens();
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).not.toContain('discovery budget');
    expect(errors.join('\n')).toContain('omitted after reaching the');
    expect(fileOpens()).toBe(MAX_COMMAND_DISCOVERY_ENTRIES);
  });

  it('reports truncation at one past the discovery budget and processes only the budget', () => {
    seedNoDescriptionFiles(MAX_COMMAND_DISCOVERY_ENTRIES + 1);
    const fileOpens = countFileOpens();
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('discovery budget');
    expect(fileOpens()).toBe(MAX_COMMAND_DISCOVERY_ENTRIES);
  });

  it('rejects a non-regular command file without blocking', (ctx) => {
    const dir = path.join(workspace, '.forge', 'commands');
    fs.mkdirSync(dir, { recursive: true });
    try {
      execFileSync('mkfifo', [path.join(dir, 'fifo-cmd.md')]);
    } catch {
      ctx.skip('mkfifo is not available on this platform.');
    }
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('command path is not a regular file');
  });
});

describe('custom command discovery failures', () => {
  function errno(message: string, code: string): NodeJS.ErrnoException {
    const error = new Error(message) as NodeJS.ErrnoException;
    error.code = code;
    return error;
  }

  function withCommandsDir(): void {
    fs.mkdirSync(path.join(workspace, '.forge', 'commands'), { recursive: true });
  }

  it('reports a non-ENOENT failure reading .forge', () => {
    const realLstat = fs.lstatSync;
    const forgePath = path.join(workspace, '.forge');
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === forgePath) throw errno('EACCES: permission denied', 'EACCES');
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('.forge: could not be read');
  });

  it('reports an unresolvable workspace realpath', () => {
    withCommandsDir();
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === workspace) throw errno('ENOENT: gone', 'ENOENT');
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('could not be resolved inside the workspace');
  });

  it('reports a commands root resolving outside the workspace', () => {
    withCommandsDir();
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith(path.join('.forge', 'commands'))) {
        return '/tmp/forge-outside-root';
      }
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('commands directory resolves outside the workspace');
  });

  it('reports a commands root redirected to a sibling inside the workspace', () => {
    withCommandsDir();
    const realRealpath = fs.realpathSync;
    const sibling = path.join(String(realRealpath.call(fs, workspace)), '.forge', 'other-commands');
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith(path.join('.forge', 'commands'))) return sibling;
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('commands directory resolves outside the workspace');
  });

  it.skipIf(!procfsAvailable)('reports an unreadable commands directory listing', () => {
    withCommandsDir();
    vi.spyOn(fs, 'opendirSync').mockImplementation((() => {
      throw errno('EACCES: permission denied', 'EACCES');
    }) as typeof fs.opendirSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('.forge/commands: could not be read');
  });

  it.skipIf(!procfsAvailable)('reports a command file that vanishes before its stat', () => {
    writeCommand('vanishing');
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith('vanishing.md')) throw errno('ENOENT: gone', 'ENOENT');
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('could not be read');
  });
});

describe('custom command post-listing identity races', () => {
  function spyLstatVerdict(
    fileName: string,
    verdict: { symbolicLink?: boolean; file?: boolean },
  ): void {
    const original = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      const stat = (original as (...a: unknown[]) => fs.Stats)(target, ...rest);
      if (String(target).endsWith(fileName)) {
        if (verdict.symbolicLink !== undefined) stat.isSymbolicLink = () => verdict.symbolicLink!;
        if (verdict.file !== undefined) stat.isFile = () => verdict.file!;
      }
      return stat;
    }) as typeof fs.lstatSync);
  }

  it('rejects a command file swapped to a symlink after listing', () => {
    writeCommand('deploy');
    spyLstatVerdict('deploy.md', { symbolicLink: true });
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('symlinked command file is rejected');
  });

  it('rejects a command path that stops being a regular file after listing', () => {
    writeCommand('deploy');
    spyLstatVerdict('deploy.md', { symbolicLink: false, file: false });
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain('command path is not a regular file');
  });

  it('loads a blank argument-hint as null', () => {
    const dir = path.join(workspace, '.forge', 'commands');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'deploy.md'),
      '---\ndescription: Deploy\nargument-hint:   \n---\n\nbody text\n',
      'utf8',
    );
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(errors).toEqual([]);
    expect(commands).toHaveLength(1);
    expect(commands[0]!.argumentHint).toBeNull();
  });

  it('fails closed when the file descriptor link vanishes after directory verification', () => {
    writeCommand('deploy', 'template marker');
    const original = fs.readlinkSync;
    let calls = 0;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      calls += 1;
      if (calls > 1) {
        const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return (original as (...a: unknown[]) => string)(target, ...rest);
    }) as typeof fs.readlinkSync);
    const { commands, errors } = loadWorkspaceCommands(workspace);
    expect(commands).toEqual([]);
    expect(errors.join('\n')).toContain(
      'requires readable /proc/self/fd to verify the opened file',
    );
  });
});
