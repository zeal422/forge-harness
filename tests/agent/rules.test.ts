import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { procfsAvailable } from '../helpers/procfs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  MAX_RULES,
  MAX_RULE_PROMPT_CHARS,
  isValidRulePathPattern,
  loadWorkspaceRules,
  renderRulePrompt,
} from '@/lib/agent/rules';
import { buildSystemPrompt } from '@/lib/agent/prompts';
import { DEFAULT_MAX_HISTORY_CHARS, compactHistory } from '@/lib/agent/compaction';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rules-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeRule(name: string, frontmatter: string, body = 'rule guidance'): void {
  const dir = path.join(workspace, '.forge', 'rules');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`);
}

describe('loadWorkspaceRules parsing', () => {
  it.skipIf(!procfsAvailable)('loads inline-list and dash-list paths in filename order', () => {
    writeRule('zeta', 'description: Zeta rules\npaths: [docs/**]');
    writeRule('alpha', 'description: Alpha rules\npaths:\n  - src/**/*.ts\n  - lib/**/*.ts');
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(errors).toEqual([]);
    expect(rules.map((rule) => rule.name)).toEqual(['alpha', 'zeta']);
    expect(rules[0]?.paths).toEqual(['src/**/*.ts', 'lib/**/*.ts']);
    expect(rules[0]?.file).toBe('.forge/rules/alpha.md');
    expect(rules[0]?.description).toBe('Alpha rules');
  });

  it.skipIf(!procfsAvailable)('accepts a single scalar paths value', () => {
    writeRule('solo', 'description: Solo\npaths: src/**');
    expect(loadWorkspaceRules(workspace).rules[0]?.paths).toEqual(['src/**']);
  });

  it('is silent for a missing rules directory', () => {
    expect(loadWorkspaceRules(workspace)).toEqual({ rules: [], errors: [] });
    fs.mkdirSync(path.join(workspace, '.forge'));
    expect(loadWorkspaceRules(workspace)).toEqual({ rules: [], errors: [] });
  });

  it.skipIf(!procfsAvailable)(
    'rejects invalid stems, missing frontmatter, and missing fields',
    () => {
      writeRule('Bad_Name', 'description: Nope\npaths: [src/**]');
      writeRule('nodesc', 'paths: [src/**]');
      writeRule('nopaths', 'description: No paths here');
      writeRule('emptybody', 'description: Empty\npaths: [src/**]', '');
      const dir = path.join(workspace, '.forge', 'rules');
      fs.writeFileSync(path.join(dir, 'plain.md'), 'no frontmatter at all');
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(rules).toEqual([]);
      const joined = errors.join('\n');
      expect(joined).toContain('invalid rule name "Bad_Name"');
      expect(joined).toContain('nodesc.md: the description field is required');
      expect(joined).toContain('nopaths.md: the paths field is required');
      expect(joined).toContain('emptybody.md: the rule body is empty');
      expect(joined).toContain('plain.md: missing or malformed frontmatter');
    },
  );

  it.skipIf(!procfsAvailable)('rejects an overlong description instead of slicing it', () => {
    writeRule('long', `description: ${'d'.repeat(501)}\npaths: [src/**]`);
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors[0]).toContain('description exceeds 500 characters');
  });

  it.skipIf(!procfsAvailable)('rejects more than 20 path patterns', () => {
    const many = Array.from({ length: 21 }, (_, index) => `src${index}/**`).join(', ');
    writeRule('many', `description: Many\npaths: [${many}]`);
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors[0]).toContain('at most 20 are allowed');
  });
});

describe('rule path pattern validation', () => {
  it.each([
    '/absolute/**',
    'src\\windows\\**',
    'src//double.ts',
    './src/**',
    '../outside/**',
    'src/../outside/**',
    'src/',
    '',
  ])('rejects invalid pattern %j', (pattern) => {
    expect(isValidRulePathPattern(pattern)).toBe(false);
  });

  it.each(['src/**/*.ts', '**/*.md', 'a', 'src/**', 'x-y_z/*.test.ts'])(
    'accepts valid pattern %j',
    (pattern) => {
      expect(isValidRulePathPattern(pattern)).toBe(true);
    },
  );

  it.skipIf(!procfsAvailable)('rejects a file whose patterns are overlong or invalid', () => {
    writeRule('escape', 'description: Escape\npaths: [../outside/**]');
    writeRule('toolong', `description: Long\npaths: [${'a'.repeat(201)}]`);
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors.join('\n')).toContain('invalid path pattern "../outside/**"');
    expect(errors.join('\n')).toContain('invalid path pattern');
  });
});

describe('loadWorkspaceRules security boundaries', () => {
  it('rejects symlinked .forge and .forge/rules components', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rules-outside-'));
    try {
      fs.writeFileSync(
        path.join(outside, 'leak.md'),
        '---\ndescription: Leak\npaths: [src/**]\n---\n\noutside guidance\n',
      );
      fs.symlinkSync(outside, path.join(workspace, '.forge'), 'dir');
      let loaded = loadWorkspaceRules(workspace);
      expect(loaded.rules).toEqual([]);
      expect(loaded.errors[0]).toContain('symlinked rules directory is rejected');

      fs.rmSync(path.join(workspace, '.forge'));
      fs.mkdirSync(path.join(workspace, '.forge'));
      fs.symlinkSync(outside, path.join(workspace, '.forge', 'rules'), 'dir');
      loaded = loadWorkspaceRules(workspace);
      expect(loaded.rules).toEqual([]);
      expect(loaded.errors[0]).toContain('.forge/rules: symlinked rules directory is rejected');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!procfsAvailable)(
    'rejects symlink and non-regular rule files, including FIFOs',
    (ctx) => {
      const dir = path.join(workspace, '.forge', 'rules');
      fs.mkdirSync(dir, { recursive: true });
      const outsideFile = path.join(workspace, 'outside.md');
      fs.writeFileSync(outsideFile, 'outside');
      fs.symlinkSync(outsideFile, path.join(dir, 'linked.md'));
      try {
        execFileSync('mkfifo', [path.join(dir, 'pipe.md')]);
      } catch {
        const loaded = loadWorkspaceRules(workspace);
        expect(loaded.errors.some((message) => message.includes('linked.md'))).toBe(true);
        ctx.skip('mkfifo is not available on this platform.');
        return;
      }
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(rules).toEqual([]);
      expect(errors.join('\n')).toContain('linked.md: symlinked rule file is rejected');
      expect(errors.join('\n')).toContain('pipe.md: rule path is not a regular file');
    },
  );

  it.skipIf(!procfsAvailable)('ignores non-Markdown entries silently', () => {
    writeRule('good', 'description: Good\npaths: [src/**]');
    const dir = path.join(workspace, '.forge', 'rules');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a rule');
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules.map((rule) => rule.name)).toEqual(['good']);
    expect(errors).toEqual([]);
  });

  it('reports an unreadable rules path instead of treating it as missing', () => {
    writeRule('good', 'description: Good\npaths: [src/**]');
    // Mocked EACCES on the rules lstat instead of chmod: the assertion
    // must hold even for a privileged runner that bypasses permission bits.
    const rulesDirAbs = path.join(workspace, '.forge', 'rules');
    const originalLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === rulesDirAbs) {
        const error = new Error('mock EACCES') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return (originalLstat as (...args: unknown[]) => unknown)(target, ...rest);
    }) as unknown as typeof fs.lstatSync);
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors[0]).toContain('rules directory could not be read (mock EACCES)');
  });

  // Swap races between listing and reading degrade to per-file diagnostics.
  function mockOpenFailure(fragment: string, code: string): void {
    const original = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (typeof target === 'string' && target.includes(fragment)) {
        const error = new Error(`mock ${code}`) as NodeJS.ErrnoException;
        error.code = code;
        throw error;
      }
      return (original as (...args: unknown[]) => number)(target, ...rest);
    }) as unknown as typeof fs.openSync);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.skipIf(!procfsAvailable)('diagnoses a rule file that vanishes before its read', () => {
    writeRule('vanish', 'description: Vanish\npaths: [src/**]');
    mockOpenFailure(`${path.sep}vanish.md`, 'ENOENT');
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors[0]).toContain('vanish.md: could not be read.');
  });

  it.skipIf(!procfsAvailable)('diagnoses a rule file that cannot be opened safely', () => {
    writeRule('locked', 'description: Locked\npaths: [src/**]');
    mockOpenFailure(`${path.sep}locked.md`, 'EACCES');
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors[0]).toContain('locked.md: could not be read safely (mock EACCES)');
  });

  it.skipIf(!procfsAvailable)(
    'diagnoses a rule file whose opened descriptor is not regular',
    () => {
      writeRule('swap', 'description: Swap\npaths: [src/**]');
      const originalFstat = fs.fstatSync;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
        const stat = originalFstat(fd);
        // Directory descriptors keep their real stat; only files lie.
        return stat.isDirectory() ? stat : ({ ...stat, isFile: () => false } as fs.Stats);
      }) as typeof fs.fstatSync);
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(rules).toEqual([]);
      expect(errors[0]).toContain('swap.md: rule path is not a regular file');
    },
  );

  it.skipIf(!procfsAvailable)(
    'rejects outside content when the rules dir is swapped for a symlink after listing',
    () => {
      writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rules-swap-'));
      try {
        fs.writeFileSync(
          path.join(outside, 'good.md'),
          '---\ndescription: Outside\npaths: [src/**]\n---\n\nOUTSIDEGUIDE\n',
        );
        const rulesDirAbs = path.join(workspace, '.forge', 'rules');
        const original = fs.opendirSync;
        let swapped = false;
        vi.spyOn(fs, 'opendirSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
          const handle = (original as (...args: unknown[]) => unknown)(target, ...rest);
          if (!swapped && typeof target === 'string' && target.startsWith('/proc/self/fd/')) {
            swapped = true;
            fs.renameSync(rulesDirAbs, path.join(workspace, '.forge', 'rules-original'));
            fs.symlinkSync(outside, rulesDirAbs, 'dir');
          }
          return handle;
        }) as unknown as typeof fs.opendirSync);
        const { rules, errors } = loadWorkspaceRules(workspace);
        expect(swapped).toBe(true);
        expect(rules).toEqual([]);
        expect(errors.some((message) => message.includes('resolves outside'))).toBe(true);
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  // Fake directory handles pin the bounded-enumeration contract: reads
  // stop at the budget plus one probe and every handle closes.
  function fakeEntry(name: string): fs.Dirent {
    return {
      name,
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    } as unknown as fs.Dirent;
  }

  function mockRulesOpendir(
    makeHandle: () => { readSync: () => fs.Dirent | null; closeSync: () => void },
  ): void {
    const original = fs.opendirSync;
    vi.spyOn(fs, 'opendirSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (typeof target === 'string' && target.startsWith('/proc/self/fd/')) {
        return makeHandle() as unknown as fs.Dir;
      }
      return (original as (...args: unknown[]) => unknown)(target, ...rest);
    }) as unknown as typeof fs.opendirSync);
  }

  function servingHandle(
    names: string[],
    counters: { closes: number },
    onRead?: (call: number) => void,
  ) {
    let index = 0;
    return {
      readSync: () => {
        onRead?.(index);
        index += 1;
        return index <= names.length ? fakeEntry(names[index - 1]!) : null;
      },
      closeSync: () => {
        counters.closes += 1;
      },
    };
  }

  it.skipIf(!procfsAvailable)(
    'stops enumeration at the discovery budget plus one probe and closes the handle',
    () => {
      writeRule('good', 'description: Good\npaths: [src/**]');
      const counters = { closes: 0 };
      let reads = 0;
      const names = [...Array.from({ length: 250 }, (_, i) => `x${i}.txt`), 'good.md'];
      mockRulesOpendir(() =>
        servingHandle(names, counters, () => {
          reads += 1;
        }),
      );
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(reads).toBe(201);
      expect(counters.closes).toBe(1);
      expect(rules).toEqual([]);
      expect(errors.some((message) => message.includes('discovery budget'))).toBe(true);
    },
  );

  it.skipIf(!procfsAvailable)(
    'never includes the 201st entry read from the rules directory',
    () => {
      writeRule('good', 'description: Good\npaths: [src/**]');
      const counters = { closes: 0 };
      const names = [...Array.from({ length: 200 }, (_, i) => `x${i}.txt`), 'good.md'];
      mockRulesOpendir(() => servingHandle(names, counters));
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(counters.closes).toBe(1);
      expect(rules).toEqual([]);
      expect(errors.some((message) => message.includes('discovery budget'))).toBe(true);
    },
  );

  it.skipIf(!procfsAvailable)(
    'processes within-budget entries in sorted order and closes the handle',
    () => {
      writeRule('b-rule', 'description: Bee\npaths: [src/**]');
      writeRule('a-rule', 'description: Ay\npaths: [src/**]');
      writeRule('c-rule', 'description: Cee\npaths: [src/**]');
      const counters = { closes: 0 };
      mockRulesOpendir(() => servingHandle(['c-rule.md', 'a-rule.md', 'b-rule.md'], counters));
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(counters.closes).toBe(1);
      expect(errors).toEqual([]);
      expect(rules.map((rule) => rule.name)).toEqual(['a-rule', 'b-rule', 'c-rule']);
    },
  );

  it.skipIf(!procfsAvailable)('closes the directory handle when a listing read fails', () => {
    writeRule('good', 'description: Good\npaths: [src/**]');
    const counters = { closes: 0 };
    mockRulesOpendir(() => ({
      readSync: () => {
        throw new Error('mock read failure');
      },
      closeSync: () => {
        counters.closes += 1;
      },
    }));
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(counters.closes).toBe(1);
    expect(rules).toEqual([]);
    expect(errors[0]).toContain('rules directory could not be read (mock read failure)');
  });

  // The open-boundary swap lands after every pre-open check, immediately
  // before the real open: only the opened-descriptor binding refuses it.
  function mockOpenSwap(fragment: string, swap: () => void): { swapped: () => boolean } {
    const original = fs.openSync;
    let didSwap = false;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (!didSwap && typeof target === 'string' && target.includes(fragment)) {
        didSwap = true;
        swap();
      }
      return (original as (...args: unknown[]) => number)(target, ...rest);
    }) as unknown as typeof fs.openSync);
    return { swapped: () => didSwap };
  }

  function mockNoProcfs(): void {
    const original = fs.readlinkSync;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (typeof target === 'string' && target.startsWith('/proc/self/fd/')) {
        throw new Error('mock no procfs');
      }
      return (original as (...args: unknown[]) => unknown)(target, ...rest);
    }) as unknown as typeof fs.readlinkSync);
  }

  it.skipIf(!procfsAvailable)(
    'rejects outside content swapped in immediately before the open',
    () => {
      writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rules-openswap-'));
      try {
        fs.writeFileSync(
          path.join(outside, 'good.md'),
          '---\ndescription: Outside\npaths: [src/**]\n---\n\nOUTSIDE-SECRET\n',
        );
        const rulesDirAbs = path.join(workspace, '.forge', 'rules');
        const { swapped } = mockOpenSwap(`${path.sep}good.md`, () => {
          fs.renameSync(rulesDirAbs, path.join(workspace, '.forge', 'rules-original'));
          fs.symlinkSync(outside, rulesDirAbs, 'dir');
        });
        const { rules, errors } = loadWorkspaceRules(workspace);
        expect(swapped()).toBe(true);
        expect(rules).toEqual([]);
        expect(errors.some((message) => message.includes('resolves outside'))).toBe(true);
        expect(JSON.stringify(rules)).not.toContain('OUTSIDE-SECRET');
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it('fails closed at the open-boundary swap when procfs is unavailable', () => {
    writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rules-openswap-fb-'));
    try {
      fs.writeFileSync(
        path.join(outside, 'good.md'),
        '---\ndescription: Outside\npaths: [src/**]\n---\n\nOUTSIDE-SECRET\n',
      );
      const rulesDirAbs = path.join(workspace, '.forge', 'rules');
      mockNoProcfs();
      const { swapped } = mockOpenSwap(`${path.sep}good.md`, () => {
        fs.renameSync(rulesDirAbs, path.join(workspace, '.forge', 'rules-original'));
        fs.symlinkSync(outside, rulesDirAbs, 'dir');
      });
      void swapped;
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(rules).toEqual([]);
      expect(errors).toEqual([
        '.forge/rules: rules directory requires readable /proc/self/fd to verify the directory.',
      ]);
      expect(JSON.stringify(rules)).not.toContain('OUTSIDE-SECRET');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects a rules directory swapped for an outside symlink before its directory open', () => {
    writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rules-dirswap-'));
    try {
      fs.writeFileSync(
        path.join(outside, 'SECRET-RULE.md'),
        '---\ndescription: Secret\npaths: [src/**]\n---\n\nOUTSIDE-SECRET\n',
      );
      const rulesDirAbs = path.join(workspace, '.forge', 'rules');
      const originalOpen = fs.openSync;
      let swapped = false;
      vi.spyOn(fs, 'openSync').mockImplementation(((
        target: unknown,
        flags: unknown,
        ...rest: unknown[]
      ) => {
        if (
          !swapped &&
          target === rulesDirAbs &&
          typeof flags === 'number' &&
          (flags & fs.constants.O_DIRECTORY) !== 0
        ) {
          swapped = true;
          fs.renameSync(rulesDirAbs, path.join(workspace, '.forge', 'rules-original'));
          fs.symlinkSync(outside, rulesDirAbs, 'dir');
        }
        return (originalOpen as (...args: unknown[]) => number)(target, flags, ...rest);
      }) as unknown as typeof fs.openSync);
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(swapped).toBe(true);
      expect(rules).toEqual([]);
      expect(errors[0]).toContain('rules directory could not be read');
      expect(errors.join('\n')).not.toContain('SECRET');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('fails closed without readable procfs and loads no rules', () => {
    writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
    mockNoProcfs();
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors).toEqual([
      '.forge/rules: rules directory requires readable /proc/self/fd to verify the directory.',
    ]);
  });

  it.skipIf(!procfsAvailable)('rejects a rules directory whose descriptor links elsewhere', () => {
    writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rules-linkswap-'));
    try {
      fs.writeFileSync(path.join(outside, 'SECRET-RULE.md'), 'secret');
      const rulesDirAbs = path.join(workspace, '.forge', 'rules');
      const originalOpen = fs.openSync;
      let swapped = false;
      vi.spyOn(fs, 'openSync').mockImplementation(((
        target: unknown,
        flags: unknown,
        ...rest: unknown[]
      ) => {
        const fd = (originalOpen as (...args: unknown[]) => number)(target, flags, ...rest);
        if (
          !swapped &&
          target === rulesDirAbs &&
          typeof flags === 'number' &&
          (flags & fs.constants.O_DIRECTORY) !== 0
        ) {
          swapped = true;
          fs.renameSync(rulesDirAbs, path.join(workspace, '.forge', 'rules-original'));
          fs.symlinkSync(outside, rulesDirAbs, 'dir');
        }
        return fd;
      }) as unknown as typeof fs.openSync);
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(swapped).toBe(true);
      expect(rules).toEqual([]);
      expect(errors).toEqual(['.forge/rules: rules directory resolves outside the workspace.']);
      expect(errors.join('\n')).not.toContain('SECRET');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!procfsAvailable)(
    'fails closed when the rule file descriptor link cannot be verified',
    () => {
      writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
      const originalReadlink = fs.readlinkSync;
      let links = 0;
      vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (typeof target === 'string' && target.startsWith('/proc/self/fd/')) {
          links += 1;
          // The directory link verifies; the file link does not.
          if (links >= 2) throw new Error('mock no file link');
        }
        return (originalReadlink as (...args: unknown[]) => unknown)(target, ...rest);
      }) as unknown as typeof fs.readlinkSync);
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(rules).toEqual([]);
      expect(errors[0]).toContain('rule file requires readable /proc/self/fd');
    },
  );

  it('fails closed when the workspace root cannot be resolved for rules', () => {
    writeRule('good', 'description: Good\npaths: [src/**]', 'inside guidance');
    const originalRealpath = fs.realpathSync;
    const resolvedWorkspace = path.resolve(workspace);
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === resolvedWorkspace) throw new Error('mock unresolvable');
      return (originalRealpath as (...args: unknown[]) => unknown)(target, ...rest);
    }) as unknown as typeof fs.realpathSync);
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors).toEqual([
      '.forge/rules: rules directory requires readable /proc/self/fd to verify the directory.',
    ]);
  });

  it('reports a .forge path that is not a directory', () => {
    fs.writeFileSync(path.join(workspace, '.forge'), 'not a dir');
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors[0]).toContain('rules path is not a directory');
  });

  it.skipIf(!procfsAvailable)(
    'skips a file over the complete-file cap and still loads later rules',
    () => {
      writeRule('aaa-big', 'description: Big\npaths: [src/**]', 'b'.repeat(9000));
      writeRule('zzz-small', 'description: Small\npaths: [src/**]');
      const { rules, errors } = loadWorkspaceRules(workspace);
      expect(rules.map((rule) => rule.name)).toEqual(['zzz-small']);
      expect(errors[0]).toContain('exceeds the 8192 byte limit including frontmatter');
    },
  );
});

describe.skipIf(!procfsAvailable)('loadWorkspaceRules bounds', () => {
  it('caps accepted rules at 20 with a diagnostic', () => {
    for (let index = 0; index < MAX_RULES + 1; index += 1) {
      writeRule(`rule-${String(index).padStart(2, '0')}`, 'description: R\npaths: [src/**]');
    }
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toHaveLength(MAX_RULES);
    expect(errors.some((message) => message.includes('ignoring the rest'))).toBe(true);
  });

  it('truncates the rule crossing the shared body budget and drops later rules', () => {
    for (const name of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) {
      writeRule(name, 'description: Budget\npaths: [src/**]', 'b'.repeat(7000));
    }
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules.map((rule) => rule.name)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(rules[4]?.truncated).toBe(true);
    const total = rules.reduce((sum, rule) => sum + Buffer.byteLength(rule.body, 'utf8'), 0);
    expect(total).toBeLessThanOrEqual(32 * 1024);
    expect(errors.some((message) => message.includes('total budget'))).toBe(true);
  });

  it('drops a rule whose multibyte body cannot fit the one remaining byte', () => {
    for (const name of ['r1', 'r2', 'r3', 'r4']) {
      writeRule(name, 'description: Budget\npaths: [src/**]', 'b'.repeat(8000));
    }
    // 4 * 8000 + 767 leaves exactly one byte of the 32 KiB budget; the next
    // rule starts with a two-byte character, so its cut is empty.
    writeRule('r5', 'description: Budget\npaths: [src/**]', 'b'.repeat(767));
    writeRule('r6', 'description: Budget\npaths: [src/**]', 'é'.repeat(50));
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules.map((rule) => rule.name)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(errors.some((message) => message.includes('was dropped'))).toBe(true);
  });

  it('bounds discovery entries and reports truncation', () => {
    writeRule('aaa-good', 'description: Good\npaths: [src/**]');
    for (let index = 0; index < 205; index += 1) {
      writeRule(`Bad_${index}`, 'description: Nope\npaths: [src/**]');
    }
    const { rules, errors } = loadWorkspaceRules(workspace);
    // Bounded reads stop at the 201st entry in filesystem order, so the
    // valid rule may or may not be among the first 200 collected; the
    // fake-handle tests above pin the exact stop and exclusion behavior.
    expect(rules.every((rule) => rule.name === 'aaa-good')).toBe(true);
    expect(errors.some((message) => message.includes('discovery budget'))).toBe(true);
  });

  const maxDescription = 'd'.repeat(500);
  const maxPaths = Array.from({ length: 20 }, () => 'a'.repeat(196));
  const maxFrontmatter = `description: ${maxDescription}\npaths:\n${maxPaths.map((p) => `  - ${p}`).join('\n')}`;

  function maxRuleRendered(name: string, bodyLength: number, truncated = false): string {
    return renderRulePrompt({
      file: `.forge/rules/${name}.md`,
      description: maxDescription,
      paths: maxPaths,
      body: 'b'.repeat(bodyLength),
      truncated,
    });
  }

  it('truncates the body of a rule that would exceed the rendered prompt budget', () => {
    let used = 0;
    for (let index = 0; index < 8; index += 1) {
      const name = `f${index}`;
      writeRule(name, maxFrontmatter, 'b'.repeat(3000));
      used += maxRuleRendered(name, 3000).length + (index > 0 ? 2 : 0);
    }
    const overhead = maxRuleRendered('victim', 0, true).length;
    const allowance = MAX_RULE_PROMPT_CHARS - used - 2 - overhead;
    expect(allowance).toBeGreaterThan(0);
    writeRule('victim', maxFrontmatter, 'b'.repeat(allowance + 400));
    writeRule('zzz', 'description: Later\npaths: [src/**]');
    const { rules, errors } = loadWorkspaceRules(workspace);
    const victim = rules.find((rule) => rule.name === 'victim')!;
    expect(victim.truncated).toBe(true);
    expect(victim.body).toBe('b'.repeat(allowance));
    expect(rules.some((rule) => rule.name === 'zzz')).toBe(false);
    expect(errors.some((message) => message.includes('rule prompt reached'))).toBe(true);
    const totalRendered = rules.map((rule) => renderRulePrompt(rule)).join('\n\n').length;
    expect(totalRendered).toBeLessThanOrEqual(MAX_RULE_PROMPT_CHARS);
  });

  it('drops a rule whose metadata alone cannot fit the remaining prompt budget', () => {
    for (let index = 0; index < 8; index += 1) {
      writeRule(`f${index}`, maxFrontmatter, 'b'.repeat(3600));
    }
    writeRule('victim', maxFrontmatter, 'b'.repeat(100));
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules.map((rule) => rule.name)).toEqual([
      'f0',
      'f1',
      'f2',
      'f3',
      'f4',
      'f5',
      'f6',
      'f7',
    ]);
    expect(
      errors.some(
        (message) => message.includes('rule prompt reached') && message.includes('was dropped'),
      ),
    ).toBe(true);
  });

  it('never leaves a lone surrogate when prompt truncation cuts between emoji', () => {
    let used = 0;
    for (let index = 0; index < 8; index += 1) {
      const name = `f${index}`;
      writeRule(name, maxFrontmatter, 'b'.repeat(3000));
      used += maxRuleRendered(name, 3000).length + (index > 0 ? 2 : 0);
    }
    const overhead = maxRuleRendered('victim', 0, true).length;
    let allowance = MAX_RULE_PROMPT_CHARS - used - 2 - overhead;
    if (allowance % 2 === 0) {
      // Flip parity so the cut lands inside a surrogate pair.
      writeRule('f7', maxFrontmatter, 'b'.repeat(3001));
      allowance -= 1;
    }
    expect(allowance).toBeGreaterThan(0);
    writeRule('victim', maxFrontmatter, '😀'.repeat(Math.ceil((allowance + 80) / 2)));
    const { rules } = loadWorkspaceRules(workspace);
    const victim = rules.find((rule) => rule.name === 'victim')!;
    expect(victim.truncated).toBe(true);
    expect(victim.body.length).toBe(allowance - 1);
    expect(victim.body.isWellFormed()).toBe(true);
  });

  it('keeps a full prompt built from max-size instructions within the history budget', async () => {
    for (let index = 0; index < 20; index += 1) {
      writeRule(`r${String(index).padStart(2, '0')}`, maxFrontmatter, 'b'.repeat(1500));
    }
    const { rules } = loadWorkspaceRules(workspace);
    const prompt = buildSystemPrompt({
      workspace,
      mode: 'auto',
      todos: [],
      model: 'm',
      toolIndex: 't'.repeat(1500),
      instructions: {
        file: 'AGENTS.md',
        content: 'r'.repeat(16 * 1024),
        truncated: true,
        global: {
          path: path.join(workspace, 'global.md'),
          content: 'g'.repeat(8 * 1024),
          truncated: true,
        },
        nested: [0, 1, 2, 3].map((index) => ({
          directory: `d${index}`,
          file: 'AGENTS.md' as const,
          content: 'n'.repeat(8 * 1024),
          truncated: true,
        })),
        rules,
        lessons: { content: 'l'.repeat(8 * 1024), truncated: true },
      },
    });
    const result = await compactHistory([{ role: 'system', content: prompt }], {
      summarizer: async () => 'summary',
    });
    expect(result.status).not.toBe('over-budget');
    expect(result.charsAfter).toBeLessThanOrEqual(DEFAULT_MAX_HISTORY_CHARS);
  });

  it('caps diagnostics at 20 plus one summary line', () => {
    for (let index = 0; index < 25; index += 1) {
      writeRule(`Bad_${index}`, 'description: Nope\npaths: [src/**]');
    }
    const { rules, errors } = loadWorkspaceRules(workspace);
    expect(rules).toEqual([]);
    expect(errors).toHaveLength(21);
    expect(errors.at(-1)).toContain('diagnostic cap');
  });
});
