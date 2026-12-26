import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_SKILL_BYTES,
  MAX_SKILL_LABEL_CHARS,
  MAX_SKILL_WALK_ENTRIES,
  MAX_SKILL_WALK_PER_DIR,
  MAX_SKILLS,
  loadWorkspaceSkills,
  type WorkspaceSkill,
} from '@/lib/agent/skills';
import { procfsAvailable } from '../helpers/procfs';

let workspace: string;
let outside: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skills-outside-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function skillFile(id: string, frontmatter: string[], body: string): { dir: string; file: string } {
  const dir = path.join(workspace, '.forge', 'skills', id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, ['---', ...frontmatter, '---', '', body].join('\n'), 'utf8');
  return { dir, file };
}

function writeValidSkill(id: string, overrides: { name?: string; body?: string } = {}): string {
  const frontmatter = ['description: Does useful work'];
  if (overrides.name !== undefined) frontmatter.unshift(`name: ${overrides.name}`);
  return skillFile(id, frontmatter, overrides.body ?? `Instructions for ${id}.`).dir;
}

describe('loadWorkspaceSkills', () => {
  it.skipIf(!procfsAvailable)(
    'loads a valid skill with label, body, and sorted supporting files',
    () => {
      const dir = writeValidSkill('code-review', {
        name: 'Code Review',
        body: 'Review diffs line by line.',
      });
      fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'references', 'checklist.md'), 'checklist', 'utf8');
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'notes', 'utf8');

      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(errors).toEqual([]);
      expect(skills).toHaveLength(1);
      expect(skills[0]).toMatchObject({
        id: 'code-review',
        name: 'Code Review',
        description: 'Does useful work',
        instructions: 'Review diffs line by line.',
        files: ['notes.txt', 'references/checklist.md'],
      });
      expect(skills[0]!.directory).toBe(dir);
    },
  );

  it.skipIf(!procfsAvailable)('falls back to the id when no display label is given', () => {
    writeValidSkill('plain-skill');
    const { skills } = loadWorkspaceSkills(workspace);
    expect(skills[0]!.name).toBe('plain-skill');
  });

  it.skipIf(!procfsAvailable)('trims frontmatter values', () => {
    skillFile('padded', ['name:   Padded Label  ', 'description:   Spaced out   '], 'Body text.');
    const { skills } = loadWorkspaceSkills(workspace);
    expect(skills[0]).toMatchObject({ name: 'Padded Label', description: 'Spaced out' });
  });

  it.skipIf(!procfsAvailable)('truncates display labels at 100 characters', () => {
    skillFile(
      'wordy-label',
      [`name: ${'N'.repeat(30_000)}`, 'description: Has a huge label'],
      'Body.',
    );
    const { skills } = loadWorkspaceSkills(workspace);
    expect(skills[0]!.name).toHaveLength(MAX_SKILL_LABEL_CHARS);
    expect(skills[0]!.name).toBe('N'.repeat(MAX_SKILL_LABEL_CHARS));
  });

  it.skipIf(!procfsAvailable)('truncates descriptions at 500 characters', () => {
    skillFile('wordy', [`description: ${'d'.repeat(600)}`], 'Body.');
    const { skills } = loadWorkspaceSkills(workspace);
    expect(skills[0]!.description).toHaveLength(500);
  });

  it('returns no skills and no errors when the skills directory is missing', () => {
    expect(loadWorkspaceSkills(workspace)).toEqual({ skills: [], errors: [] });
    fs.mkdirSync(path.join(workspace, '.forge'), { recursive: true });
    expect(loadWorkspaceSkills(workspace)).toEqual({ skills: [], errors: [] });
  });

  it.skipIf(!procfsAvailable)(
    'rejects a skill without a description and still loads valid skills',
    () => {
      skillFile('no-description', ['name: Nameless'], 'Body without description.');
      writeValidSkill('good-skill');
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills.map((skill) => skill.id)).toEqual(['good-skill']);
      expect(errors.join('\n')).toContain('.forge/skills/no-description/SKILL.md');
      expect(errors.join('\n')).toContain('description field is required');
    },
  );

  it.skipIf(!procfsAvailable)('rejects empty bodies', () => {
    skillFile('empty-body', ['description: Has no body'], '');
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toEqual([]);
    expect(errors.join('\n')).toContain('instructions body is empty');
  });

  it.skipIf(!procfsAvailable)('rejects malformed frontmatter', () => {
    const dir = path.join(workspace, '.forge', 'skills', 'broken-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'no frontmatter here\n', 'utf8');
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toEqual([]);
    expect(errors.join('\n')).toContain('missing or malformed frontmatter');
  });

  it.skipIf(!procfsAvailable)('rejects invalid directory ids', () => {
    for (const id of ['Bad_ID', '-leading-dash', 'has space', 'a'.repeat(65)]) {
      skillFile(id, ['description: Sneaky'], 'Body.');
    }
    writeValidSkill('valid-one');
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills.map((skill) => skill.id)).toEqual(['valid-one']);
    expect(errors.join('\n')).toContain('invalid skill id "Bad_ID"');
    expect(errors.join('\n')).toContain('invalid skill id "-leading-dash"');
  });

  it('rejects a directory without SKILL.md', () => {
    fs.mkdirSync(path.join(workspace, '.forge', 'skills', 'hollow-skill'), { recursive: true });
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toEqual([]);
    expect(errors.join('\n')).toContain('missing SKILL.md');
  });

  it.skipIf(!procfsAvailable)(`caps the catalog at ${MAX_SKILLS} skills`, () => {
    for (let index = 0; index < MAX_SKILLS + 5; index += 1) {
      writeValidSkill(`skill-${String(index).padStart(2, '0')}`);
    }
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toHaveLength(MAX_SKILLS);
    expect(errors.join('\n')).toContain(`More than ${MAX_SKILLS} skills`);
  });

  it('rejects SKILL.md files over the 32 KB cap', () => {
    skillFile('oversized', ['description: Too big'], 'x'.repeat(MAX_SKILL_BYTES));
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toEqual([]);
    expect(errors.join('\n')).toContain('byte limit');
  });
});

describe('skill loader security', () => {
  it.skipIf(!procfsAvailable)(
    'rejects a symlinked skill directory without loading outside content',
    () => {
      const target = path.join(outside, 'linked-skill');
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(
        path.join(target, 'SKILL.md'),
        '---\ndescription: Outside skill\n---\n\noutside secret body\n',
        'utf8',
      );
      fs.mkdirSync(path.join(workspace, '.forge', 'skills'), { recursive: true });
      fs.symlinkSync(target, path.join(workspace, '.forge', 'skills', 'linked-skill'), 'dir');
      writeValidSkill('inside-skill');

      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills.map((skill) => skill.id)).toEqual(['inside-skill']);
      expect(errors.join('\n')).toContain('symlinked skill directory is rejected');
      expect(JSON.stringify(skills)).not.toContain('outside secret body');
    },
  );

  it('rejects a symlinked SKILL.md that escapes the workspace', () => {
    const outsideFile = path.join(outside, 'SKILL.md');
    fs.writeFileSync(
      outsideFile,
      '---\ndescription: Outside skill\n---\n\noutside secret body\n',
      'utf8',
    );
    const dir = path.join(workspace, '.forge', 'skills', 'escape-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(dir, 'SKILL.md'));

    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toEqual([]);
    expect(errors.join('\n')).toContain('symlinked SKILL.md is rejected');
    expect(JSON.stringify(skills)).not.toContain('outside secret body');
  });

  it('rejects a symlinked .forge directory', () => {
    const target = path.join(outside, 'forge-root');
    fs.mkdirSync(path.join(target, 'skills', 'sneaky-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(target, 'skills', 'sneaky-skill', 'SKILL.md'),
      '---\ndescription: Sneaky\n---\n\nsneaky body\n',
      'utf8',
    );
    fs.symlinkSync(target, path.join(workspace, '.forge'), 'dir');

    const { skills, errors } = loadWorkspaceSkills(workspace);
    const loaded: WorkspaceSkill[] = skills;
    expect(loaded).toEqual([]);
    expect(errors.join('\n')).toContain('symlinked skills directory is rejected');
  });

  it.skipIf(!procfsAvailable)('rejects a non-regular SKILL.md without blocking', (ctx) => {
    const dir = path.join(workspace, '.forge', 'skills', 'fifo-skill');
    fs.mkdirSync(dir, { recursive: true });
    try {
      execFileSync('mkfifo', [path.join(dir, 'SKILL.md')]);
    } catch {
      ctx.skip('mkfifo is not available on this platform.');
    }
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toEqual([]);
    expect(errors.join('\n')).toContain('not a regular file');
  });

  it.skipIf(!procfsAvailable)(
    'skips supporting-file symlinks and caps the sorted list at 10',
    () => {
      const dir = writeValidSkill('many-files');
      for (let index = 11; index >= 0; index -= 1) {
        fs.writeFileSync(path.join(dir, `f${String(index).padStart(2, '0')}.txt`), 'x', 'utf8');
      }
      const outsideFile = path.join(outside, 'secret.txt');
      fs.writeFileSync(outsideFile, 'outside supporting content', 'utf8');
      fs.symlinkSync(outsideFile, path.join(dir, 'a-link.txt'));
      fs.symlinkSync(outside, path.join(dir, 'linked-dir'), 'dir');

      const { skills } = loadWorkspaceSkills(workspace);
      expect(skills[0]!.files).toHaveLength(10);
      expect(skills[0]!.files).toEqual([...skills[0]!.files].sort());
      expect(skills[0]!.files[0]).toBe('f00.txt');
      expect(skills[0]!.files).not.toContain('a-link.txt');
      expect(skills[0]!.files.some((file) => file.startsWith('linked-dir'))).toBe(false);
    },
  );
});

describe('loadWorkspaceSkills defensive paths', () => {
  it('reports a skills path that is a regular file', () => {
    fs.writeFileSync(path.join(workspace, '.forge'), 'not a directory', 'utf8');
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toEqual([]);
    expect(errors.join('\n')).toContain('.forge: skills path is not a directory');
  });

  it.skipIf(!procfsAvailable)('ignores stray files at the skills root', () => {
    writeValidSkill('tidy-skill');
    fs.writeFileSync(path.join(workspace, '.forge', 'skills', 'README.txt'), 'hi', 'utf8');
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills.map((skill) => skill.id)).toEqual(['tidy-skill']);
    expect(errors).toEqual([]);
  });

  it.skipIf(!procfsAvailable)('stops the supporting walk at the depth guard', () => {
    const dir = writeValidSkill('deep-skill');
    fs.writeFileSync(path.join(dir, 'shallow.txt'), 'x', 'utf8');
    let deep = dir;
    for (let index = 0; index < 35; index += 1) {
      deep = path.join(deep, 'd');
      fs.mkdirSync(deep, { recursive: true });
    }
    fs.writeFileSync(path.join(deep, 'deep.txt'), 'x', 'utf8');
    const { skills } = loadWorkspaceSkills(workspace);
    expect(skills[0]!.files).toEqual(['shallow.txt']);
  });

  it('skips a skill whose SKILL.md cannot be opened', () => {
    writeValidSkill('unreadable-skill');
    vi.spyOn(fs, 'openSync').mockImplementationOnce((() => {
      throw new Error('open failed');
    }) as typeof fs.openSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('could not be opened safely');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips a skill whose descriptor is not a regular file at read time', () => {
    writeValidSkill('swapped-skill');
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce((() => ({
      isFile: () => false,
    })) as unknown as typeof fs.fstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('is not a regular file');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects when the skills root resolves outside the workspace', () => {
    writeValidSkill('anchored-skill');
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      const text = String(target);
      return text.endsWith(`${path.sep}.forge${path.sep}skills`)
        ? outside
        : realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skills directory resolves outside the workspace');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('skips a skill directory whose realpath cannot be resolved', () => {
    writeValidSkill('fragile-skill');
    const realRealpath = fs.realpathSync;
    let calls = 0;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      calls += 1;
      if (calls === 3) throw new Error('realpath failed');
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('skill directory could not be read');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe('skill discovery error reporting', () => {
  it('reports EACCES on .forge instead of treating it as missing', () => {
    writeValidSkill('hidden-skill');
    const realLstat = fs.lstatSync;
    const forgePath = path.join(workspace, '.forge');
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === forgePath) throw errnoError('EACCES', 'permission denied');
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('.forge: could not be read (permission denied)');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports EACCES on .forge/skills', () => {
    writeValidSkill('hidden-skill');
    const realLstat = fs.lstatSync;
    const skillsPath = path.join(workspace, '.forge', 'skills');
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === skillsPath) throw errnoError('EACCES', 'permission denied');
      return realLstat.call(fs, target);
    }) as typeof fs.lstatSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('.forge/skills: could not be read (permission denied)');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports a realpath failure for the workspace', () => {
    writeValidSkill('hidden-skill');
    const realRealpath = fs.realpathSync;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === workspace) throw errnoError('EACCES', 'permission denied');
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('could not be resolved inside the workspace');
      expect(errors.join('\n')).toContain('permission denied');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reports a realpath failure for the skills root', () => {
    writeValidSkill('hidden-skill');
    const realRealpath = fs.realpathSync;
    const skillsPath = path.join(workspace, '.forge', 'skills');
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target) === skillsPath) throw errnoError('EACCES', 'permission denied');
      return realRealpath.call(fs, target);
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('could not be resolved inside the workspace');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('skill descriptor race resistance', () => {
  it('rejects a SKILL.md swapped for an outside symlink between lstat and open', () => {
    const { file } = skillFile('race-skill', ['description: Race skill'], 'inside body');
    const outsideFile = path.join(outside, 'outside-SKILL.md');
    fs.writeFileSync(
      outsideFile,
      '---\ndescription: Outside skill\n---\n\noutside secret body\n',
      'utf8',
    );
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target) === file) {
        fs.rmSync(file);
        fs.symlinkSync(outsideFile, file);
      }
      return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
    }) as unknown as typeof fs.openSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('could not be opened safely');
      expect(JSON.stringify({ skills, errors })).not.toContain('outside secret body');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects a skill directory swapped for an outside symlink after validation', () => {
    const dir = writeValidSkill('swapdir-skill');
    const outsideDir = path.join(outside, 'outside-skill-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, 'SKILL.md'),
      '---\ndescription: Outside skill\n---\n\noutside secret body\n',
      'utf8',
    );
    const moved = path.join(outside, 'moved-swapdir-skill');
    const realRealpath = fs.realpathSync;
    let calls = 0;
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      calls += 1;
      const result = realRealpath.call(fs, target);
      if (calls === 3) {
        fs.renameSync(dir, moved);
        fs.symlinkSync(outsideDir, dir, 'dir');
      }
      return result;
    }) as typeof fs.realpathSync);
    try {
      const { skills, errors } = loadWorkspaceSkills(workspace);
      expect(skills).toEqual([]);
      expect(errors.join('\n')).toContain('symlinked skill directory is rejected');
      expect(JSON.stringify({ skills, errors })).not.toContain('outside secret body');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.skipIf(!procfsAvailable)(
    'skips a supporting directory swapped for an outside symlink during the walk',
    () => {
      const dir = writeValidSkill('support-swap');
      fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep', 'utf8');
      const nested = path.join(dir, 'nested');
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, 'inside.txt'), 'inside', 'utf8');
      const outsideDir = path.join(outside, 'outside-supporting');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'outside-secret.txt'), 'secret', 'utf8');
      const moved = path.join(outside, 'moved-nested');
      const realOpen = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
        const text = String(target);
        if (text.includes('/proc/self/fd/') && text.endsWith('/nested')) {
          fs.renameSync(nested, moved);
          fs.symlinkSync(outsideDir, nested, 'dir');
        }
        return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
      }) as unknown as typeof fs.openSync);
      try {
        const { skills, errors } = loadWorkspaceSkills(workspace);
        expect(skills.map((skill) => skill.id)).toEqual(['support-swap']);
        expect(skills[0]!.files).toContain('keep.txt');
        expect(skills[0]!.files).not.toContain('nested/inside.txt');
        expect(skills[0]!.files.some((file) => file.includes('outside-secret'))).toBe(false);
        expect(errors.join('\n')).toContain('supporting directory');
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.skipIf(!procfsAvailable)(
    'does not list a supporting file swapped for a symlink during the walk',
    () => {
      const dir = writeValidSkill('file-swap');
      const victim = path.join(dir, 'victim.txt');
      fs.writeFileSync(victim, 'victim', 'utf8');
      const outsideFile = path.join(outside, 'outside.txt');
      fs.writeFileSync(outsideFile, 'outside file content', 'utf8');
      const realOpen = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
        const text = String(target);
        if (text.includes('/proc/self/fd/') && text.endsWith('/victim.txt')) {
          fs.rmSync(victim);
          fs.symlinkSync(outsideFile, victim);
        }
        return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
      }) as unknown as typeof fs.openSync);
      try {
        const { skills, errors } = loadWorkspaceSkills(workspace);
        expect(skills).toHaveLength(1);
        expect(skills[0]!.files).not.toContain('victim.txt');
        expect(errors.join('\n')).toContain('supporting file could not be verified');
        expect(JSON.stringify({ skills, errors })).not.toContain('outside file content');
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.skipIf(!procfsAvailable)(
    'skips the skill when its directory is swapped before the supporting walk',
    () => {
      const dir = writeValidSkill('root-swap');
      const outsideDir = path.join(outside, 'outside-root-swap');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(
        path.join(outsideDir, 'SKILL.md'),
        '---\ndescription: Outside skill\n---\n\noutside secret body\n',
        'utf8',
      );
      fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'outside', 'utf8');
      const moved = path.join(outside, 'moved-root-swap');
      const realOpen = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
        if (String(target) === dir) {
          fs.renameSync(dir, moved);
          fs.symlinkSync(outsideDir, dir, 'dir');
        }
        return (realOpen as (...args: unknown[]) => number).call(fs, target, ...rest);
      }) as unknown as typeof fs.openSync);
      try {
        const { skills, errors } = loadWorkspaceSkills(workspace);
        expect(skills).toEqual([]);
        expect(errors.join('\n')).toContain('skill directory could not be opened safely');
        expect(JSON.stringify({ skills, errors })).not.toContain('outside secret body');
      } finally {
        vi.restoreAllMocks();
      }
    },
  );
});

describe.skipIf(!procfsAvailable)('supporting walk budgets', () => {
  it('stops at the per-directory budget and reports a truncated listing', () => {
    const dir = writeValidSkill('wide-skill');
    for (let index = 0; index < MAX_SKILL_WALK_PER_DIR + 5; index += 1) {
      fs.writeFileSync(path.join(dir, `f${String(index).padStart(3, '0')}.txt`), 'x', 'utf8');
    }
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.files.length).toBeLessThanOrEqual(10);
    expect(skills[0]!.files).toEqual([...skills[0]!.files].sort());
    expect(errors.join('\n')).toContain('supporting file traversal exceeded its budget');
    expect(errors.join('\n')).toContain(`${MAX_SKILL_WALK_ENTRIES} entries total`);
    expect(errors.join('\n')).toContain(`${MAX_SKILL_WALK_PER_DIR} per directory`);
  });

  it('stops at the total entry budget across directories', () => {
    const dir = writeValidSkill('total-wide');
    for (let sub = 0; sub < 6; sub += 1) {
      const subDir = path.join(dir, `sub-${sub}`);
      fs.mkdirSync(subDir, { recursive: true });
      for (let index = 0; index < 90; index += 1) {
        fs.writeFileSync(path.join(subDir, `f${String(index).padStart(2, '0')}.txt`), 'x', 'utf8');
      }
    }
    const { skills, errors } = loadWorkspaceSkills(workspace);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.files.length).toBeLessThanOrEqual(10);
    expect(skills[0]!.files).toEqual([...skills[0]!.files].sort());
    expect(errors.join('\n')).toContain('supporting file traversal exceeded');
  });
});
