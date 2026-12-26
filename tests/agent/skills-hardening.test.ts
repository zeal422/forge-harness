import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_SKILL_BYTES, loadWorkspaceSkills } from '@/lib/agent/skills';
import { procfsAvailable } from '../helpers/procfs';

let workspace: string;
let outside: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-hard-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-hard-out-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function writeSkill(id: string, body = 'inside body'): { dir: string; file: string } {
  const dir = path.join(workspace, '.forge', 'skills', id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, `---\ndescription: Hardening skill\n---\n\n${body}\n`, 'utf8');
  return { dir, file };
}

function skillsRoot(): string {
  return path.join(workspace, '.forge', 'skills');
}

describe('descriptor-bound SKILL.md read', () => {
  it('rejects when the file identity changes between lstat and read', () => {
    const { dir, file } = writeSkill('identity-swap');
    const replacement = path.join(dir, 'replacement.md');
    fs.writeFileSync(
      replacement,
      '---\ndescription: Replacement\n---\n\nreplacement body\n',
      'utf8',
    );
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target) === file) fs.renameSync(replacement, file);
      return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
    }) as unknown as typeof fs.openSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('changed on disk during load');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects when the file grows past the cap before the descriptor size check', () => {
    const { file } = writeSkill('growing-skill');
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target) === file) fs.appendFileSync(file, 'x'.repeat(MAX_SKILL_BYTES));
      return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
    }) as unknown as typeof fs.openSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('exceeds the 32768 byte limit');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.skipIf(!procfsAvailable)(
    'rejects when the file grows past the cap during the bounded read',
    () => {
      const { file } = writeSkill('late-growth');
      const realFstat = fs.fstatSync;
      vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((fd: number) => {
        const stat = realFstat.call(fs, fd);
        fs.appendFileSync(file, 'y'.repeat(MAX_SKILL_BYTES));
        return stat;
      }) as typeof fs.fstatSync);
      try {
        const { skills, errors } = loadWorkspaceSkills(workspace);
        expect(skills).toEqual([]);
        expect(errors.join('\n')).toContain('exceeds the 32768 byte limit');
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it('reports a read failure when fstat throws', () => {
    writeSkill('fstat-fails');
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce((() => {
      throw new Error('fstat failed');
    }) as typeof fs.fstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('SKILL.md: could not be read.');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects when the resolved file path is outside the skill directory', () => {
    writeSkill('resolved-outside');
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith('SKILL.md')) return path.join(outside, 'SKILL.md');
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('resolves outside the skill directory');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports when the file path cannot be resolved at read time', () => {
    writeSkill('unresolvable-file');
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith('SKILL.md')) throw new Error('gone');
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('could not be resolved inside the skill directory');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects when the descriptor link points outside the skill directory', () => {
    writeSkill('link-outside');
    vi.spyOn(fs, 'readlinkSync').mockImplementationOnce(() => path.join(outside, 'SKILL.md'));
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('resolves outside the skill directory');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects when procfs is unreadable at read time', () => {
    writeSkill('no-procfs-read', 'secret body marker');
    vi.spyOn(fs, 'readlinkSync').mockImplementation(() => {
      const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    });
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain(
        'requires readable /proc/self/fd to verify the opened file.',
      );
      expect(JSON.stringify({ skills, errors })).not.toContain('secret body marker');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.skipIf(!procfsAvailable)('accepts a relative descriptor link', () => {
    writeSkill('relative-link');
    vi.spyOn(fs, 'readlinkSync').mockImplementationOnce(() => 'SKILL.md');
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(errors).toEqual([]);
      expect(skills).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('discovery and directory verification failures', () => {
  it('reports a non-Error discovery failure', () => {
    writeSkill('string-error');
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === skillsRoot()) {
        throw 'denied-string'; // exercises the String() fallback in errorText
      }
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('.forge/skills: could not be read (denied-string)');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports a skills-root readdir failure', () => {
    writeSkill('readdir-fails');
    const realReaddir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target) === skillsRoot()) throw new Error('read denied');
      return (realReaddir as (...args: unknown[]) => unknown).call(fs, target, ...rest);
    }) as typeof fs.readdirSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('could not be read (read denied)');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects a skill directory resolving outside the workspace', () => {
    const { dir } = writeSkill('dir-outside');
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === dir) return path.join(outside, 'dir-outside');
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skill directory resolves outside the workspace');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects a skill directory that is not a directory at lstat time', () => {
    const { dir } = writeSkill('dir-not-dir');
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === dir) {
        return {
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isFile: () => true,
        } as unknown as fs.Stats;
      }
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skill directory is not a directory');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

function mockFstatCall(callNumber: number, mutate: (stat: fs.Stats) => fs.Stats): void {
  const realFstat = fs.fstatSync;
  let calls = 0;
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
    calls += 1;
    const stat = realFstat.call(fs, fd) as fs.Stats;
    return calls === callNumber ? mutate(stat) : stat;
  }) as typeof fs.fstatSync);
}

function fakeStatLike(stat: fs.Stats, overrides: Partial<fs.Stats>): fs.Stats {
  const fake = Object.create(Object.getPrototypeOf(stat)) as fs.Stats;
  Object.assign(fake, stat, overrides);
  return fake;
}

describe.skipIf(!procfsAvailable)('supporting walk verification failures', () => {
  it('skips the skill when the root descriptor identity changes', () => {
    writeSkill('root-identity');
    mockFstatCall(2, (stat) => fakeStatLike(stat, { ino: stat.ino + 1 } as Partial<fs.Stats>));
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skill directory changed on disk during load');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips the skill when the root descriptor throws on fstat', () => {
    writeSkill('root-fstat-throws');
    const realFstat = fs.fstatSync;
    let calls = 0;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      calls += 1;
      if (calls === 2) throw new Error('fstat boom');
      return realFstat.call(fs, fd);
    }) as typeof fs.fstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skill directory could not be verified');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips the skill when the root descriptor link points outside', () => {
    writeSkill('root-link-outside');
    const realReadlink = fs.readlinkSync;
    let calls = 0;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: fs.PathLike) => {
      calls += 1;
      if (calls === 2) return path.join(outside, 'root-swap');
      return realReadlink.call(fs, target);
    }) as typeof fs.readlinkSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skill directory resolves outside the workspace');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('loads with no files when opendir fails during the walk', () => {
    writeSkill('opendir-fails');
    vi.spyOn(fs, 'opendirSync').mockImplementationOnce((() => {
      throw new Error('opendir denied');
    }) as typeof fs.opendirSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('supporting directory could not be opened safely');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('loads with no files when directory reading fails during the walk', () => {
    writeSkill('dir-read-fails');
    const fakeDir = {
      readSync: () => {
        throw new Error('read denied');
      },
      closeSync: () => undefined,
    };
    vi.spyOn(fs, 'opendirSync').mockImplementationOnce(() => fakeDir as unknown as fs.Dir);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('supporting directory could not be read safely');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips a nested directory whose lstat fails through the parent', () => {
    const { dir } = writeSkill('child-lstat-fails');
    fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).includes('/proc/self/fd/') && String(target).endsWith('/nested')) {
        throw new Error('lstat denied');
      }
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(errors.join('\n')).toContain('nested: supporting directory could not be verified');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips a nested directory swapped to a symlink before its lstat', () => {
    const { dir } = writeSkill('child-becomes-link');
    const nested = path.join(dir, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'inside.txt'), 'inside', 'utf8');
    const outsideDir = path.join(outside, 'outside-nested');
    fs.mkdirSync(outsideDir, { recursive: true });
    const realLstat = fs.lstatSync;
    let swapped = false;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      const text = String(target);
      if (!swapped && text.includes('/proc/self/fd/') && text.endsWith('/nested')) {
        swapped = true;
        fs.renameSync(nested, path.join(outside, 'moved-nested'));
        fs.symlinkSync(outsideDir, nested, 'dir');
      }
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('nested: supporting directory could not be verified');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips a nested directory whose descriptor identity changes', () => {
    const { dir } = writeSkill('child-identity');
    fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'nested', 'inside.txt'), 'inside', 'utf8');
    mockFstatCall(3, (stat) => fakeStatLike(stat, { ino: stat.ino + 1 } as Partial<fs.Stats>));
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('resolves outside the skill directory');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips a nested directory whose descriptor fstat throws', () => {
    const { dir } = writeSkill('child-fstat-throws');
    fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    const realFstat = fs.fstatSync;
    let calls = 0;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      calls += 1;
      if (calls === 3) throw new Error('fstat boom');
      return realFstat.call(fs, fd);
    }) as typeof fs.fstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('nested: supporting directory could not be verified');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not list a supporting file swapped to a symlink before verification', () => {
    const { dir } = writeSkill('file-becomes-link');
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'victim', 'utf8');
    const outsideFile = path.join(outside, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside', 'utf8');
    const realLstat = fs.lstatSync;
    let swapped = false;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      const text = String(target);
      if (!swapped && text.includes('/proc/self/fd/') && text.endsWith('/victim.txt')) {
        swapped = true;
        fs.rmSync(victim);
        fs.symlinkSync(outsideFile, victim);
      }
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('victim.txt: supporting file could not be verified');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not list a supporting file whose descriptor identity changes', () => {
    const { dir } = writeSkill('file-identity');
    fs.writeFileSync(path.join(dir, 'only.txt'), 'only', 'utf8');
    mockFstatCall(3, (stat) => fakeStatLike(stat, { ino: stat.ino + 1 } as Partial<fs.Stats>));
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('only.txt: supporting file could not be verified');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports only the first verification error across multiple bad files', () => {
    const { dir } = writeSkill('two-bad-files');
    fs.writeFileSync(path.join(dir, 'aaa.txt'), 'a', 'utf8');
    fs.writeFileSync(path.join(dir, 'zzz.txt'), 'z', 'utf8');
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      const text = String(target);
      if (
        text.includes('/proc/self/fd/') &&
        (text.endsWith('/aaa.txt') || text.endsWith('/zzz.txt'))
      ) {
        throw new Error('open denied');
      }
      return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
    }) as unknown as typeof fs.openSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      const verifyErrors = errors.filter((line) =>
        line.includes('supporting file could not be verified'),
      );
      expect(verifyErrors).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('skill discovery without readable procfs', () => {
  function mockNoProcfs(): void {
    vi.spyOn(fs, 'readlinkSync').mockImplementation(() => {
      const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    });
  }

  it('rejects a valid skill with no supporting files', () => {
    writeSkill('plain-skill', 'plain body here');
    mockNoProcfs();
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain(
        'requires readable /proc/self/fd to verify the opened file.',
      );
      expect(JSON.stringify({ skills, errors })).not.toContain('plain body here');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects a valid skill with supporting files', () => {
    const { dir } = writeSkill('supported-skill', 'supported body here');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'notes', 'utf8');
    mockNoProcfs();
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain(
        'requires readable /proc/self/fd to verify the opened file.',
      );
      expect(JSON.stringify({ skills, errors })).not.toContain('supported body here');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.skipIf(!procfsAvailable)(
    'fails closed in the walk when only the directory link is unreadable',
    () => {
      writeSkill('walk-no-procfs', 'walk body');
      const realReadlink = fs.readlinkSync;
      let calls = 0;
      vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: fs.PathLike) => {
        calls += 1;
        if (calls === 1) return realReadlink.call(fs, target);
        const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }) as typeof fs.readlinkSync);
      try {
        const { skills, errors } = loadWorkspaceSkills(workspace);
        expect(skills).toEqual([]);
        expect(errors.join('\n')).toContain(
          'supporting file traversal requires readable /proc/self/fd.',
        );
      } finally {
        vi.restoreAllMocks();
      }
    },
  );
});

describe.skipIf(!procfsAvailable)('deleted-marker descriptor links', () => {
  function mockReadlinkAtCall(
    callNumber: number,
    valueFor: (realValue: () => string) => string,
  ): void {
    const realReadlink = fs.readlinkSync;
    let calls = 0;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: fs.PathLike) => {
      calls += 1;
      if (calls === callNumber) {
        return valueFor(() => realReadlink.call(fs, target) as string);
      }
      return realReadlink.call(fs, target);
    }) as typeof fs.readlinkSync);
  }

  it('traverses a supporting directory literally named with a deleted suffix', () => {
    const { dir } = writeSkill('literal-deleted');
    const literal = path.join(dir, 'references (deleted)');
    fs.mkdirSync(literal, { recursive: true });
    fs.writeFileSync(path.join(literal, 'guide.md'), 'guide', 'utf8');
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(errors).toEqual([]);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.files).toEqual(['references (deleted)/guide.md']);
  });

  it('rejects a deleted-marked SKILL.md descriptor link', () => {
    const { file } = writeSkill('deleted-file-link');
    const expected = fs.realpathSync(file);
    mockReadlinkAtCall(1, () => `${expected} (deleted)`);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('resolves outside the skill directory');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects a deleted-marked root directory descriptor link', () => {
    const { dir } = writeSkill('deleted-root-link');
    const expected = fs.realpathSync(dir);
    mockReadlinkAtCall(2, () => `${expected} (deleted)`);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skill directory resolves outside the workspace');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('omits a child directory with a deleted-marked descriptor link', () => {
    const { dir } = writeSkill('deleted-child-link');
    const nested = path.join(dir, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'inside.txt'), 'inside', 'utf8');
    const expected = fs.realpathSync(nested);
    mockReadlinkAtCall(3, () => `${expected} (deleted)`);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('resolves outside the skill directory');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('omits a supporting file with a deleted-marked descriptor link', () => {
    const { dir } = writeSkill('deleted-file-entry');
    fs.writeFileSync(path.join(dir, 'only.txt'), 'only', 'utf8');
    const expected = path.join(fs.realpathSync(dir), 'only.txt');
    mockReadlinkAtCall(3, () => `${expected} (deleted)`);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toHaveLength(1);
      expect(skills[0]!.files).toEqual([]);
      expect(errors.join('\n')).toContain('only.txt: supporting file could not be verified');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
