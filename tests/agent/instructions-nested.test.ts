import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { procfsAvailable } from '../helpers/procfs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_NESTED_ENTRIES,
  MAX_NESTED_FILE_BYTES,
  loadNestedInstructions,
} from '@/lib/agent/instructions';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeNested(relativeDir: string, name: string, content: string): void {
  const dir = path.join(workspace, relativeDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
}

describe.skipIf(!procfsAvailable)('loadNestedInstructions ordering and scoping', () => {
  it('collects nested files shallow-to-deep in sorted order, ignoring the root file', () => {
    writeNested('.', 'AGENTS.md', 'root guidance');
    writeNested('src', 'AGENTS.md', 'src guidance');
    writeNested('src/app', 'CLAUDE.md', 'app guidance');
    writeNested('docs', 'GEMINI.md', 'docs guidance');
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(errors).toEqual([]);
    expect(nested.map((entry) => `${entry.directory}/${entry.file}`)).toEqual([
      'docs/GEMINI.md',
      'src/AGENTS.md',
      'src/app/CLAUDE.md',
    ]);
    expect(nested.map((entry) => entry.content)).toEqual([
      'docs guidance',
      'src guidance',
      'app guidance',
    ]);
  });

  it('takes the first non-empty regular candidate per directory', () => {
    writeNested('src', 'AGENTS.md', '   ');
    writeNested('src', 'CLAUDE.md', 'claude guidance');
    writeNested('src', 'GEMINI.md', 'gemini guidance');
    const { nested } = loadNestedInstructions(workspace);
    expect(nested).toEqual([
      expect.objectContaining({ directory: 'src', file: 'CLAUDE.md', content: 'claude guidance' }),
    ]);
  });

  it('skips skipped directories entirely', () => {
    for (const skipped of ['node_modules', '.git', '.forge', 'dist', 'target']) {
      writeNested(skipped, 'AGENTS.md', `${skipped} guidance`);
    }
    writeNested('src', 'AGENTS.md', 'src guidance');
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(errors).toEqual([]);
    expect(nested.map((entry) => entry.directory)).toEqual(['src']);
  });

  it('never follows a symlinked directory', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'outside guidance');
      fs.symlinkSync(outside, path.join(workspace, 'linked'), 'dir');
      writeNested('src', 'AGENTS.md', 'src guidance');
      const { nested } = loadNestedInstructions(workspace);
      expect(nested.map((entry) => entry.directory)).toEqual(['src']);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('skips a symlink instruction file in favor of the next candidate', () => {
    const dir = path.join(workspace, 'src');
    fs.mkdirSync(dir, { recursive: true });
    const outsideFile = path.join(workspace, 'outside.md');
    fs.writeFileSync(outsideFile, 'outside guidance');
    fs.symlinkSync(outsideFile, path.join(dir, 'AGENTS.md'));
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'claude guidance');
    const { nested } = loadNestedInstructions(workspace);
    expect(nested).toEqual([
      expect.objectContaining({ file: 'CLAUDE.md', content: 'claude guidance' }),
    ]);
  });
});

describe('loadNestedInstructions caps and failures', () => {
  it.skipIf(!procfsAvailable)(
    'truncates an oversized nested file at the per-file cap and marks it',
    () => {
      writeNested('src', 'AGENTS.md', 'a'.repeat(MAX_NESTED_FILE_BYTES + 100));
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(errors).toEqual([]);
      expect(nested[0]?.truncated).toBe(true);
      expect(Buffer.byteLength(nested[0]?.content ?? '', 'utf8')).toBe(MAX_NESTED_FILE_BYTES);
    },
  );

  it.skipIf(!procfsAvailable)(
    'truncates the file crossing the total budget and drops later files',
    () => {
      for (const name of ['d1', 'd2', 'd3', 'd4', 'd5']) {
        writeNested(name, 'AGENTS.md', 'a'.repeat(MAX_NESTED_FILE_BYTES + 100));
      }
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested.map((entry) => entry.directory)).toEqual(['d1', 'd2', 'd3', 'd4']);
      expect(nested[3]?.truncated).toBe(true);
      const total = nested.reduce(
        (sum, entry) => sum + Buffer.byteLength(entry.content, 'utf8'),
        0,
      );
      expect(total).toBeLessThanOrEqual(32 * 1024);
      expect(errors.some((message) => message.includes('total budget'))).toBe(true);
    },
  );

  it.skipIf(!procfsAvailable)(
    'reports no cap diagnostic when exactly the maximum number of nested files exist',
    () => {
      for (let index = 0; index < 20; index += 1) {
        writeNested(`dir${String(index).padStart(2, '0')}`, 'AGENTS.md', `guidance ${index}`);
      }
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toHaveLength(20);
      expect(errors).toEqual([]);
    },
  );

  it.skipIf(!procfsAvailable)(
    'reports no cap diagnostic when the 21st candidate is empty and skipped',
    () => {
      for (let index = 0; index < 20; index += 1) {
        writeNested(`dir${String(index).padStart(2, '0')}`, 'AGENTS.md', `guidance ${index}`);
      }
      writeNested('dir20', 'AGENTS.md', '   \n\t  ');
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toHaveLength(20);
      expect(errors).toEqual([]);
    },
  );

  it.skipIf(!procfsAvailable)(
    'reports the cap diagnostic for a non-empty 21st candidate and keeps the first 20',
    () => {
      for (let index = 0; index < 21; index += 1) {
        writeNested(`dir${String(index).padStart(2, '0')}`, 'AGENTS.md', `guidance ${index}`);
      }
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toHaveLength(20);
      expect(nested.at(-1)?.directory).toBe('dir19');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('More than 20 nested instruction files');
    },
  );

  it.skipIf(!procfsAvailable)(
    'rejects outside content when a directory is swapped for a symlink after listing',
    () => {
      writeNested('src', 'AGENTS.md', 'inside guidance');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-swap-'));
      try {
        fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDEGUIDE');
        const original = fs.opendirSync;
        let swapped = false;
        let fdEnumerations = 0;
        vi.spyOn(fs, 'opendirSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
          const handle = (original as (...args: unknown[]) => unknown)(target, ...rest);
          // The second descriptor enumeration is the src visit (root is
          // first); swapping there lands after src listing, before its read.
          const isSrcEnumeration =
            typeof target === 'string' &&
            target.startsWith('/proc/self/fd/') &&
            fdEnumerations++ === 1;
          if (!swapped && isSrcEnumeration) {
            swapped = true;
            fs.renameSync(path.join(workspace, 'src'), path.join(workspace, 'src-original'));
            fs.symlinkSync(outside, path.join(workspace, 'src'), 'dir');
          }
          return handle;
        }) as unknown as typeof fs.opendirSync);
        const { nested, errors } = loadNestedInstructions(workspace);
        expect(swapped).toBe(true);
        expect(nested).toEqual([]);
        expect(errors.some((message) => message.includes('resolves outside'))).toBe(true);
        expect(JSON.stringify(nested)).not.toContain('OUTSIDEGUIDE');
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!procfsAvailable)(
    'cuts the crossing file to the remaining total budget, below the per-file cap',
    () => {
      writeNested('d1', 'AGENTS.md', 'a'.repeat(4000));
      for (const name of ['d2', 'd3', 'd4']) {
        writeNested(name, 'AGENTS.md', 'a'.repeat(MAX_NESTED_FILE_BYTES));
      }
      writeNested('d5', 'AGENTS.md', 'a'.repeat(9000));
      const { nested } = loadNestedInstructions(workspace);
      const crossing = nested.find((entry) => entry.directory === 'd5')!;
      expect(crossing.truncated).toBe(true);
      expect(Buffer.byteLength(crossing.content, 'utf8')).toBe(32 * 1024 - 4000 - 3 * 8192);
    },
  );

  it.skipIf(!procfsAvailable)('caps the number of nested files', () => {
    for (let index = 0; index < 22; index += 1) {
      writeNested(`dir${String(index).padStart(2, '0')}`, 'AGENTS.md', `guidance ${index}`);
    }
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toHaveLength(20);
    expect(errors.some((message) => message.includes('More than 20 nested'))).toBe(true);
  });

  it.skipIf(!procfsAvailable)('reports the depth budget and stops descending', () => {
    let relative = '';
    for (let depth = 1; depth <= 10; depth += 1) {
      relative = relative ? `${relative}/d${depth}` : `d${depth}`;
      writeNested(relative, 'AGENTS.md', `depth ${depth} guidance`);
    }
    // A second deep chain proves the depth diagnostic is emitted only once.
    let secondRelative = '';
    for (let depth = 1; depth <= 10; depth += 1) {
      secondRelative = secondRelative ? `${secondRelative}/e${depth}` : `e${depth}`;
      writeNested(secondRelative, 'AGENTS.md', `second depth ${depth} guidance`);
    }
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested.map((entry) => entry.directory)).toHaveLength(16);
    expect(errors.filter((message) => message.includes('depth budget'))).toHaveLength(1);
  });

  it.skipIf(!procfsAvailable)('reports an unreadable directory instead of looking empty', () => {
    writeNested('locked', 'AGENTS.md', 'hidden guidance');
    const locked = path.join(workspace, 'locked');
    // Mocked EACCES on the directory open instead of chmod: the assertion
    // must hold even for a privileged runner that bypasses permission bits.
    const originalOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === locked) {
        const error = new Error('mock EACCES') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return (originalOpen as (...args: unknown[]) => number)(target, ...rest);
    }) as unknown as typeof fs.openSync);
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toEqual([]);
    expect(errors.some((message) => message.includes('locked'))).toBe(true);
    expect(errors.some((message) => message.includes('mock EACCES'))).toBe(true);
  });

  it.skipIf(!procfsAvailable)(
    'reports the entry budget when the workspace is wider than the cap',
    () => {
      for (let index = 0; index <= MAX_NESTED_ENTRIES; index += 1) {
        fs.writeFileSync(path.join(workspace, `f${String(index).padStart(5, '0')}.txt`), 'x');
      }
      writeNested('src', 'AGENTS.md', 'src guidance');
      const { errors } = loadNestedInstructions(workspace);
      expect(errors.some((message) => message.includes('entry budget'))).toBe(true);
    },
  );

  it.skipIf(!procfsAvailable)(
    'diagnoses a total-budget cut that leaves only an incomplete character',
    () => {
      for (const name of ['d1', 'd2', 'd3']) {
        writeNested(name, 'AGENTS.md', 'a'.repeat(MAX_NESTED_FILE_BYTES));
      }
      writeNested('d4', 'AGENTS.md', 'a'.repeat(MAX_NESTED_FILE_BYTES - 1));
      // One budget byte remains: this file starts with a two-byte character,
      // so the capped read truncates to empty instead of a skippable file.
      writeNested('d5', 'AGENTS.md', `é${'b'.repeat(100)}`);
      writeNested('d6', 'AGENTS.md', 'small guidance');
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested.map((entry) => entry.directory)).toEqual(['d1', 'd2', 'd3', 'd4']);
      expect(errors.some((message) => message.includes('total budget'))).toBe(true);
    },
  );

  it.skipIf(!procfsAvailable)('still skips a genuinely empty nested file silently', () => {
    writeNested('d1', 'AGENTS.md', '   \n\t  ');
    writeNested('d2', 'AGENTS.md', 'real guidance');
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested.map((entry) => entry.directory)).toEqual(['d2']);
    expect(errors).toEqual([]);
  });

  it('reports a missing workspace root instead of an empty result', () => {
    const { nested, errors } = loadNestedInstructions(path.join(workspace, 'missing-root'));
    expect(nested).toEqual([]);
    expect(errors[0]).toContain('Nested instructions in .: directory could not be read');
  });

  it.skipIf(!procfsAvailable)('caps nested diagnostics at 20 plus one summary line', () => {
    const lockedDirs: string[] = [];
    for (let index = 0; index < 25; index += 1) {
      const name = `locked${String(index).padStart(2, '0')}`;
      writeNested(name, 'AGENTS.md', 'hidden guidance');
      lockedDirs.push(path.join(workspace, name));
    }
    // Mocked EACCES on each locked directory open instead of chmod, so
    // the cap arithmetic holds even for a privileged runner.
    const lockedSet = new Set(lockedDirs);
    const originalOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (typeof target === 'string' && lockedSet.has(target)) {
        const error = new Error('mock EACCES') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return (originalOpen as (...args: unknown[]) => number)(target, ...rest);
    }) as unknown as typeof fs.openSync);
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toEqual([]);
    expect(errors).toHaveLength(21);
    expect(errors.at(-1)).toContain('diagnostic cap');
  });

  it.skipIf(!procfsAvailable)(
    'stops with a diagnostic when nested content fills the total exactly',
    () => {
      for (const name of ['d1', 'd2', 'd3', 'd4']) {
        writeNested(name, 'AGENTS.md', 'a'.repeat(MAX_NESTED_FILE_BYTES));
      }
      writeNested('d5', 'AGENTS.md', 'overflow guidance');
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested.map((entry) => entry.directory)).toEqual(['d1', 'd2', 'd3', 'd4']);
      expect(errors.some((message) => message.includes('total budget'))).toBe(true);
    },
  );

  // A file that vanishes or turns unreadable between listing and reading
  // must degrade to a diagnostic or a skip, never a thrown load.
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

  it.skipIf(!procfsAvailable)('skips a nested file that vanishes before its read', () => {
    writeNested('src', 'AGENTS.md', 'src guidance');
    mockOpenFailure(`${path.sep}src${path.sep}AGENTS.md`, 'ENOENT');
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toEqual([]);
    expect(errors).toEqual([]);
  });

  it.skipIf(!procfsAvailable)('diagnoses a nested file that cannot be opened safely', () => {
    writeNested('src', 'CLAUDE.md', 'src guidance');
    mockOpenFailure(`${path.sep}src${path.sep}CLAUDE.md`, 'EACCES');
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toEqual([]);
    expect(errors[0]).toContain('could not be read safely (mock EACCES)');
  });

  // Fake directory handles pin the bounded-enumeration contract: reads
  // stop at the shared budget plus one probe, and every handle closes.
  function fakeEntry(name: string): fs.Dirent {
    return {
      name,
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    } as unknown as fs.Dirent;
  }

  function mockOpendirWith(
    handleFor: (
      target: string,
      fdEnumerationIndex: number,
    ) => { readSync: () => fs.Dirent | null; closeSync: () => void } | null,
  ): void {
    const original = fs.opendirSync;
    let fdEnumerations = 0;
    vi.spyOn(fs, 'opendirSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (typeof target === 'string' && target.startsWith('/proc/self/fd/')) {
        const fake = handleFor(target, fdEnumerations);
        fdEnumerations += 1;
        if (fake) return fake as unknown as fs.Dir;
      }
      return (original as (...args: unknown[]) => unknown)(target, ...rest);
    }) as unknown as typeof fs.opendirSync);
  }

  it.skipIf(!procfsAvailable)(
    'stops enumeration at the entry budget plus one probe and closes the handle',
    () => {
      let reads = 0;
      let closes = 0;
      mockOpendirWith((_target, index) => {
        if (index !== 0) return null;
        return {
          readSync: () => {
            reads += 1;
            return reads <= MAX_NESTED_ENTRIES + 10 ? fakeEntry(`f${reads}.txt`) : null;
          },
          closeSync: () => {
            closes += 1;
          },
        };
      });
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(reads).toBe(MAX_NESTED_ENTRIES + 1);
      expect(closes).toBe(1);
      expect(nested).toEqual([]);
      expect(errors.some((message) => message.includes('entry budget'))).toBe(true);
    },
  );

  it.skipIf(!procfsAvailable)('closes every directory handle on a normal nested walk', () => {
    writeNested('src', 'AGENTS.md', 'src guidance');
    let opens = 0;
    let closes = 0;
    const original = fs.opendirSync;
    vi.spyOn(fs, 'opendirSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const real = (original as (...args: unknown[]) => fs.Dir)(target, ...rest);
      opens += 1;
      return {
        readSync: () => real.readSync(),
        closeSync: () => {
          closes += 1;
          real.closeSync();
        },
      } as unknown as fs.Dir;
    }) as unknown as typeof fs.opendirSync);
    const { nested } = loadNestedInstructions(workspace);
    expect(nested).toHaveLength(1);
    expect(opens).toBeGreaterThanOrEqual(2);
    expect(closes).toBe(opens);
  });

  it.skipIf(!procfsAvailable)('closes the directory handle when a listing read fails', () => {
    writeNested('src', 'AGENTS.md', 'src guidance');
    let closes = 0;
    mockOpendirWith((_target, index) => {
      if (index !== 1) return null;
      let calls = 0;
      return {
        readSync: () => {
          calls += 1;
          if (calls === 2) throw new Error('mock read failure');
          return fakeEntry('AGENTS.md');
        },
        closeSync: () => {
          closes += 1;
        },
      };
    });
    const { errors } = loadNestedInstructions(workspace);
    expect(closes).toBe(1);
    expect(errors.some((message) => message.includes('could not be read'))).toBe(true);
  });

  // The open-boundary swap lands after every pre-open check, immediately
  // before the real open: only the opened-descriptor binding can refuse it.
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
      writeNested('src', 'AGENTS.md', 'inside guidance');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-openswap-'));
      try {
        fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE-SECRET');
        const { swapped } = mockOpenSwap(`${path.sep}src${path.sep}AGENTS.md`, () => {
          fs.renameSync(path.join(workspace, 'src'), path.join(workspace, 'src-original'));
          fs.symlinkSync(outside, path.join(workspace, 'src'), 'dir');
        });
        const { nested, errors } = loadNestedInstructions(workspace);
        expect(swapped()).toBe(true);
        expect(nested).toEqual([]);
        expect(errors.some((message) => message.includes('resolves outside'))).toBe(true);
        expect(JSON.stringify(nested)).not.toContain('OUTSIDE-SECRET');
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it('fails closed without readable procfs instead of loading legit files by path', () => {
    writeNested('src', 'AGENTS.md', 'inside guidance');
    mockNoProcfs();
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toEqual([]);
    expect(errors).toEqual([
      'Nested instructions in .: directory requires readable /proc/self/fd to verify the directory.',
    ]);
    expect(JSON.stringify(nested)).not.toContain('inside guidance');
  });

  it('rejects the open-boundary swap when procfs is unavailable', () => {
    writeNested('src', 'AGENTS.md', 'inside guidance');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-openswap-fb-'));
    try {
      fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE-SECRET');
      mockNoProcfs();
      mockOpenSwap(`${path.sep}src${path.sep}AGENTS.md`, () => {
        fs.renameSync(path.join(workspace, 'src'), path.join(workspace, 'src-original'));
        fs.symlinkSync(outside, path.join(workspace, 'src'), 'dir');
      });
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toEqual([]);
      expect(errors.some((message) => message.includes('requires readable /proc/self/fd'))).toBe(
        true,
      );
      expect(JSON.stringify(nested)).not.toContain('OUTSIDE-SECRET');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects repeated swaps when procfs is unavailable instead of accepting path state', () => {
    writeNested('src', 'AGENTS.md', 'inside guidance');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-sandwich-'));
    try {
      fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE-SECRET');
      mockNoProcfs();
      const srcAbs = path.join(workspace, 'src');
      const originalOpen = fs.openSync;
      let swapped = false;
      vi.spyOn(fs, 'openSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (
          !swapped &&
          typeof target === 'string' &&
          target.includes(`${path.sep}src${path.sep}AGENTS.md`)
        ) {
          swapped = true;
          fs.renameSync(srcAbs, path.join(workspace, 'src-original'));
          fs.symlinkSync(outside, srcAbs, 'dir');
          const fd = (originalOpen as (...args: unknown[]) => number)(target, ...rest);
          // Swap back inside before returning the outside descriptor:
          // descriptor-only binding rejects regardless of pathname state.
          fs.rmSync(srcAbs);
          fs.renameSync(path.join(workspace, 'src-original'), srcAbs);
          return fd;
        }
        return (originalOpen as (...args: unknown[]) => number)(target, ...rest);
      }) as unknown as typeof fs.openSync);
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toEqual([]);
      expect(errors.some((message) => message.includes('requires readable /proc/self/fd'))).toBe(
        true,
      );
      expect(JSON.stringify(nested)).not.toContain('OUTSIDE-SECRET');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!procfsAvailable)(
    'rejects a child directory swapped for an outside symlink before its directory open',
    () => {
      writeNested('src', 'AGENTS.md', 'inside guidance');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-dirswap-'));
      try {
        fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE-SECRET');
        fs.writeFileSync(path.join(outside, 'SECRET-INSIDE.md'), 'secret');
        const srcAbs = path.join(workspace, 'src');
        const originalOpen = fs.openSync;
        let swapped = false;
        vi.spyOn(fs, 'openSync').mockImplementation(((
          target: unknown,
          flags: unknown,
          ...rest: unknown[]
        ) => {
          if (
            !swapped &&
            target === srcAbs &&
            typeof flags === 'number' &&
            (flags & fs.constants.O_DIRECTORY) !== 0
          ) {
            swapped = true;
            fs.renameSync(srcAbs, path.join(workspace, 'src-original'));
            fs.symlinkSync(outside, srcAbs, 'dir');
          }
          return (originalOpen as (...args: unknown[]) => number)(target, flags, ...rest);
        }) as unknown as typeof fs.openSync);
        const { nested, errors } = loadNestedInstructions(workspace);
        expect(swapped).toBe(true);
        expect(nested).toEqual([]);
        expect(errors.some((message) => message.includes('could not be read'))).toBe(true);
        expect(errors.join('\n')).not.toContain('SECRET');
        expect(JSON.stringify(nested)).not.toContain('SECRET');
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!procfsAvailable)(
    'rejects a directory whose opened descriptor links away from its expected path',
    () => {
      writeNested('src', 'AGENTS.md', 'inside guidance');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-nested-linkswap-'));
      try {
        fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE-SECRET');
        fs.writeFileSync(path.join(outside, 'SECRET-INSIDE.md'), 'secret');
        const srcAbs = path.join(workspace, 'src');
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
            target === srcAbs &&
            typeof flags === 'number' &&
            (flags & fs.constants.O_DIRECTORY) !== 0
          ) {
            // The descriptor stays pinned to the real directory while its
            // pathname moves: its link no longer names the expected path.
            swapped = true;
            fs.renameSync(srcAbs, path.join(workspace, 'src-original'));
            fs.symlinkSync(outside, srcAbs, 'dir');
          }
          return fd;
        }) as unknown as typeof fs.openSync);
        const { nested, errors } = loadNestedInstructions(workspace);
        expect(swapped).toBe(true);
        expect(nested).toEqual([]);
        expect(errors.some((message) => message.includes('directory resolves outside'))).toBe(true);
        expect(errors.join('\n')).not.toContain('SECRET');
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it('rejects a directory descriptor that does not stat as a directory', () => {
    writeNested('src', 'AGENTS.md', 'inside guidance');
    const originalFstat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const stat = originalFstat(fd);
      return stat.isDirectory()
        ? ({ ...stat, isDirectory: () => false, isFile: () => false } as fs.Stats)
        : stat;
    }) as typeof fs.fstatSync);
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toEqual([]);
    expect(errors.some((message) => message.includes('directory resolves outside'))).toBe(true);
  });

  it.skipIf(!procfsAvailable)(
    'fails closed when the file descriptor link cannot be verified',
    () => {
      writeNested('src', 'AGENTS.md', 'inside guidance');
      const originalReadlink = fs.readlinkSync;
      let links = 0;
      vi.spyOn(fs, 'readlinkSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
        if (typeof target === 'string' && target.startsWith('/proc/self/fd/')) {
          links += 1;
          // Root and src directory links verify; the file link does not.
          if (links >= 3) throw new Error('mock no file link');
        }
        return (originalReadlink as (...args: unknown[]) => unknown)(target, ...rest);
      }) as unknown as typeof fs.readlinkSync);
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toEqual([]);
      expect(errors[0]).toContain('nested instruction file requires readable /proc/self/fd');
    },
  );

  it.skipIf(!procfsAvailable)(
    'diagnoses a nested file whose opened descriptor is not regular',
    () => {
      writeNested('src', 'AGENTS.md', 'src guidance');
      const originalFstat = fs.fstatSync;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
        const stat = originalFstat(fd);
        // Directory descriptors keep their real stat; only files lie.
        return stat.isDirectory() ? stat : ({ ...stat, isFile: () => false } as fs.Stats);
      }) as typeof fs.fstatSync);
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toEqual([]);
      expect(errors[0]).toContain('could not be read safely (not a regular file)');
    },
  );

  it('refuses nested reads when the workspace root cannot be resolved', () => {
    writeNested('src', 'AGENTS.md', 'src guidance');
    const original = fs.realpathSync;
    const resolvedWorkspace = path.resolve(workspace);
    vi.spyOn(fs, 'realpathSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === resolvedWorkspace) throw new Error('mock unresolvable');
      return (original as (...args: unknown[]) => unknown)(target, ...rest);
    }) as unknown as typeof fs.realpathSync);
    const { nested, errors } = loadNestedInstructions(workspace);
    expect(nested).toEqual([]);
    expect(errors.some((message) => message.includes('requires readable /proc/self/fd'))).toBe(
      true,
    );
  });

  it.skipIf(!procfsAvailable)(
    'reports the directory budget when the workspace has more directories than the cap',
    () => {
      for (let index = 0; index < 2005; index += 1) {
        fs.mkdirSync(path.join(workspace, `d${String(index).padStart(4, '0')}`));
      }
      const { nested, errors } = loadNestedInstructions(workspace);
      expect(nested).toEqual([]);
      expect(errors.some((message) => message.includes('directory budget'))).toBe(true);
    },
  );
});
