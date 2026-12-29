import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globTool, grepTool } from '@/lib/tools/search';
import { ToolInputError } from '@/lib/tools/types';
import type { ToolContext } from '@/lib/tools/types';

let workspace: string;
let ctx: ToolContext;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-search-'));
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
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('glob tool', () => {
  it('finds files by extension', async () => {
    fs.mkdirSync(path.join(workspace, 'src/nested'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src/a.ts'), 'a');
    fs.writeFileSync(path.join(workspace, 'src/nested/b.tsx'), 'b');
    fs.writeFileSync(path.join(workspace, 'README.md'), 'c');
    const result = await globTool.execute({ pattern: 'src/**/*.ts*' }, ctx);
    const data = result.data as { matches: string[] };
    expect(data.matches).toEqual(['src/a.ts', 'src/nested/b.tsx']);
  });

  it('applies limits and base paths', async () => {
    fs.mkdirSync(path.join(workspace, 'pkg'), { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      fs.writeFileSync(path.join(workspace, 'pkg', `f${index}.ts`), 'x');
    }
    const limited = await globTool.execute({ pattern: 'pkg/*.ts', limit: 2 }, ctx);
    const data = limited.data as { matches: string[]; truncated: boolean; total: number };
    expect(data.matches).toHaveLength(2);
    expect(data.truncated).toBe(true);
    expect(data.total).toBe(5);
    expect(limited.output).toContain('showing 2 of 5');

    const based = await globTool.execute({ pattern: '*.ts', path: 'pkg' }, ctx);
    expect(based.output).toContain('pkg/f0.ts');
  });

  it('returns no matches for malformed patterns', async () => {
    const result = await globTool.execute({ pattern: '[[' }, ctx);
    expect(result.output).toBe('(no matches)');
  });

  it('ignores node_modules and .git', async () => {
    fs.mkdirSync(path.join(workspace, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'node_modules/pkg/index.js'), 'x');
    fs.writeFileSync(path.join(workspace, 'index.js'), 'y');
    const result = await globTool.execute({ pattern: '**/*.js' }, ctx);
    expect(result.output).toContain('index.js');
    expect(result.output).not.toContain('node_modules');
  });
});

describe('grep tool', () => {
  it('matches regexes with file and line numbers', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src/a.ts'), 'const alpha = 1;\nconst beta = 2;\n');
    fs.writeFileSync(path.join(workspace, 'src/b.ts'), 'nothing here\n');
    const result = await grepTool.execute({ pattern: 'alpha|beta' }, ctx);
    expect(result.output).toContain('src/a.ts:1: const alpha = 1;');
    expect(result.output).toContain('src/a.ts:2: const beta = 2;');
    expect(result.output).not.toContain('b.ts');
  });

  it('supports case-insensitive and glob filters', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'HELLO\n');
    fs.writeFileSync(path.join(workspace, 'b.md'), 'hello\n');
    const result = await grepTool.execute(
      { pattern: 'hello', caseInsensitive: true, glob: '**/*.txt' },
      ctx,
    );
    expect(result.output).toContain('a.txt:1: HELLO');
    expect(result.output).not.toContain('b.md');
  });

  it('skips NUL-byte files and trims long lines', async () => {
    fs.writeFileSync(path.join(workspace, 'nul.txt'), Buffer.from('needle\u0000here'));
    fs.writeFileSync(path.join(workspace, 'long.txt'), `${'x'.repeat(400)} needle\n`);
    const result = await grepTool.execute({ pattern: 'needle' }, ctx);
    expect(result.output).toContain('long.txt:1: ');
    const match = (result.data as { matches: Array<{ path: string; text: string }> }).matches.find(
      (item) => item.path === 'long.txt',
    );
    expect(match?.text.length).toBeLessThanOrEqual(300);
  });

  it('ignores binary files and noisy directories', async () => {
    fs.mkdirSync(path.join(workspace, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'node_modules/pkg/x.js'), 'needle');
    fs.writeFileSync(path.join(workspace, 'image.png'), Buffer.from([0x00, 0x01]));
    const result = await grepTool.execute({ pattern: 'needle' }, ctx);
    expect(result.output).toContain('0 matches');
  });

  it('supports file paths, custom limits and glob filters', async () => {
    fs.writeFileSync(path.join(workspace, 'single.txt'), 'alpha\nbeta\n');
    const fileResult = await grepTool.execute({ pattern: 'alpha', path: 'single.txt' }, ctx);
    expect(fileResult.output).toContain('single.txt:1: alpha');
    expect(fileResult.output).not.toContain('beta');

    fs.writeFileSync(path.join(workspace, 'many.txt'), 'hit1\nhit2\nhit3\n');
    const limited = await grepTool.execute(
      { pattern: 'hit', path: 'many.txt', maxResults: 2 },
      ctx,
    );
    const data = limited.data as { truncated: boolean; matches: unknown[] };
    expect(data.matches).toHaveLength(2);
    expect(data.truncated).toBe(true);

    fs.writeFileSync(path.join(workspace, 'skip.log'), 'needle');
    const filtered = await grepTool.execute({ pattern: 'needle', glob: '**/*.txt' }, ctx);
    expect(filtered.output).toContain('0 matches');
  });

  it('rejects malformed input and skips oversized files', async () => {
    await expect(globTool.execute({ pattern: 123 } as never, ctx)).rejects.toThrow(ToolInputError);
    await expect(grepTool.execute({}, ctx)).rejects.toThrow(ToolInputError);
    fs.writeFileSync(path.join(workspace, 'huge.log'), 'x'.repeat(2_100_000));
    fs.writeFileSync(path.join(workspace, 'small.txt'), 'needle\n');
    const result = await grepTool.execute({ pattern: 'needle' }, ctx);
    expect(result.output).not.toContain('huge.log');
    expect(result.output).toContain('small.txt:1: needle');
  });

  it('skips symlinked directories while walking', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sym-'));
    fs.writeFileSync(path.join(outside, 'needle.txt'), 'needle');
    fs.symlinkSync(outside, path.join(workspace, 'sym'));
    const result = await grepTool.execute({ pattern: 'needle' }, ctx);
    expect(result.output).toContain('0 matches');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('does not leak symlinked directory content through a glob filter', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sym-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'needle outside secret');
    fs.symlinkSync(outside, path.join(workspace, 'link'));
    fs.writeFileSync(path.join(workspace, 'real.txt'), 'needle inside');
    const result = await grepTool.execute({ pattern: 'needle', glob: '**/*.txt' }, ctx);
    expect(result.output).toContain('real.txt:1: needle inside');
    expect(result.output).not.toContain('outside');
    expect(result.output).not.toContain('link/secret.txt');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('does not list files under symlinked directories', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sym-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'hidden');
    fs.symlinkSync(outside, path.join(workspace, 'link'));
    fs.writeFileSync(path.join(workspace, 'real.txt'), 'visible');
    const result = await globTool.execute({ pattern: '**/*.txt' }, ctx);
    const data = result.data as { matches: string[] };
    expect(data.matches).toContain('real.txt');
    expect(data.matches).not.toContain('link/secret.txt');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('does not read through a symlinked file matched by a glob filter', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sym-'));
    fs.writeFileSync(path.join(outside, 'needle.txt'), 'needle through link');
    fs.symlinkSync(path.join(outside, 'needle.txt'), path.join(workspace, 'link.txt'));
    const result = await grepTool.execute({ pattern: 'needle', glob: '**/*.txt' }, ctx);
    expect(result.output).toContain('0 matches');
    expect(result.output).not.toContain('through link');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('does not traverse a symlinked component named by the glob pattern', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sym-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'needle outside secret');
    fs.symlinkSync(outside, path.join(workspace, 'link'));
    const globResult = await globTool.execute({ pattern: 'link/*.txt' }, ctx);
    const globData = globResult.data as { matches: string[] };
    expect(globData.matches).not.toContain('link/secret.txt');
    const grepResult = await grepTool.execute({ pattern: 'needle', glob: 'link/*.txt' }, ctx);
    expect(grepResult.output).toContain('0 matches');
    expect(grepResult.output).not.toContain('outside secret');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('still follows a symlinked component that resolves inside the workspace', async () => {
    fs.mkdirSync(path.join(workspace, 'realdir'));
    fs.writeFileSync(path.join(workspace, 'realdir', 'note.txt'), 'needle inside target');
    fs.symlinkSync(path.join(workspace, 'realdir'), path.join(workspace, 'linkdir'));
    const grepResult = await grepTool.execute({ pattern: 'needle', glob: 'linkdir/*.txt' }, ctx);
    expect(grepResult.output).toContain('needle inside target');
  });

  it('hides glob matches that address the parent directory', async () => {
    const outsideFile = `forge-outside-${Date.now()}.txt`;
    const outsidePath = path.join(os.tmpdir(), outsideFile);
    fs.writeFileSync(outsidePath, 'needle outside parent\n');
    try {
      const globResult = await globTool.execute({ pattern: `../${outsideFile}` }, ctx);
      const globData = globResult.data as { matches: string[] };
      expect(globData.matches).toEqual([]);
      const grepResult = await grepTool.execute(
        { pattern: 'needle', glob: `../${outsideFile}` },
        ctx,
      );
      expect(grepResult.output).toContain('0 matches');
      expect(grepResult.output).not.toContain('outside parent');
    } finally {
      fs.rmSync(outsidePath, { force: true });
    }
  });

  it('includes dotdot-prefixed filenames inside the workspace', async () => {
    fs.writeFileSync(path.join(workspace, '..notes.txt'), 'needle in dotdot notes\n');
    const globResult = await globTool.execute({ pattern: '..notes.txt' }, ctx);
    const globData = globResult.data as { matches: string[] };
    expect(globData.matches).toContain('..notes.txt');
    const grepResult = await grepTool.execute({ pattern: 'needle', glob: '..notes.txt' }, ctx);
    expect(grepResult.output).toContain('..notes.txt:1: needle in dotdot notes');
  });

  it('rejects a file glob base as not a directory', async () => {
    fs.writeFileSync(path.join(workspace, 'base-file.txt'), 'x');
    await expect(
      globTool.execute({ pattern: '*.txt', path: 'base-file.txt' }, ctx),
    ).rejects.toThrow(ToolInputError);
    await expect(
      globTool.execute({ pattern: '*.txt', path: 'base-file.txt' }, ctx),
    ).rejects.toThrow(/is not a directory/);
  });

  it('labels broken in-workspace symlinks separately from outside matches', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-glob-out-'));
    fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside');
    fs.writeFileSync(path.join(workspace, 'real.txt'), 'needle');
    fs.symlinkSync(path.join(workspace, 'missing-target.txt'), path.join(workspace, 'broken.txt'));
    fs.symlinkSync(path.join(outside, 'outside.txt'), path.join(workspace, 'link-out.txt'));
    const result = await globTool.execute({ pattern: '*.txt' }, ctx);
    const data = result.data as { matches: string[]; filteredOut?: number };
    expect(data.matches).toContain('real.txt');
    expect(data.matches).not.toContain('broken.txt');
    expect(data.matches).not.toContain('link-out.txt');
    expect(data.filteredOut).toBe(2);
    expect(result.output).toContain('1 broken symlink match hidden');
    expect(result.output).toContain('1 match outside the workspace hidden');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('rejects a symlinked workspace root instead of anchoring to its target', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-search-rootlink-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'needle outside');
    const linkedWorkspace = path.join(path.dirname(workspace), `linked-${Date.now()}`);
    fs.symlinkSync(outside, linkedWorkspace, 'dir');
    const linkedCtx = { ...ctx, workspace: linkedWorkspace };
    try {
      await expect(grepTool.execute({ pattern: 'needle' }, linkedCtx)).rejects.toThrow(
        /outside the session workspace/,
      );
      await expect(globTool.execute({ pattern: '*.txt' }, linkedCtx)).rejects.toThrow(
        /outside the session workspace/,
      );
    } finally {
      fs.rmSync(linkedWorkspace, { force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports a missing grep base as a tool input error', async () => {
    await expect(grepTool.execute({ pattern: 'x', path: 'missing.txt' }, ctx)).rejects.toThrow(
      ToolInputError,
    );
    await expect(grepTool.execute({ pattern: 'x', path: 'missing.txt' }, ctx)).rejects.toThrow(
      'does not exist',
    );
  });

  it('reports a missing glob base as a tool input error', async () => {
    await expect(globTool.execute({ pattern: '*.txt', path: 'missing-dir' }, ctx)).rejects.toThrow(
      ToolInputError,
    );
  });

  it('rejects invalid regular expressions', async () => {
    await expect(grepTool.execute({ pattern: '(' }, ctx)).rejects.toBeInstanceOf(ToolInputError);
  });

  it('stops listing files once the walk budget is exhausted', async () => {
    const manyDir = path.join(workspace, 'many');
    fs.mkdirSync(manyDir, { recursive: true });
    for (let index = 0; index < 5001; index += 1) {
      fs.writeFileSync(path.join(manyDir, `f${index}.txt`), '');
    }
    const result = await grepTool.execute({ pattern: 'needle' }, ctx);
    expect(result.output).toContain('0 matches');
    // Without the walk budget every file would be scanned; the budget
    // stops the listing (and therefore the scan) at exactly 5,000 files.
    expect((result.data as { filesScanned: number }).filesScanned).toBe(5000);
    expect(result.output).toContain('walk stopped at 5,000 files');
    expect((result.data as { walkTruncated: boolean }).walkTruncated).toBe(true);
  }, 30_000);

  it('skips non-regular files while walking', async () => {
    fs.writeFileSync(path.join(workspace, 'real.txt'), 'needle here');
    execFileSync('mkfifo', [path.join(workspace, 'pipe')]);
    const result = await grepTool.execute({ pattern: 'needle' }, ctx);
    expect(result.output).toContain('real.txt:1');
  });

  it('truncates when matches reach the limit in an earlier file', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'needle a');
    fs.writeFileSync(path.join(workspace, 'b.txt'), 'needle b');
    const result = await grepTool.execute({ pattern: 'needle', maxResults: 1 }, ctx);
    expect(result.output).toContain('(truncated)');
    const data = result.data as { matches: unknown[] };
    expect(data.matches).toHaveLength(1);
  });
});

describe('glob tool outside-workspace note', () => {
  it('uses the singular wording for one filtered match', async () => {
    const outside = fs.mkdtempSync(path.join(path.dirname(workspace), 'forge-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'one.txt'), 'x');
      const result = await globTool.execute({ pattern: `../${path.basename(outside)}/*.txt` }, ctx);
      expect(result.output).toContain('1 match outside the workspace hidden');
      const data = result.data as { filteredOut?: number };
      expect(data.filteredOut).toBe(1);

      fs.writeFileSync(path.join(outside, 'two.txt'), 'y');
      const plural = await globTool.execute({ pattern: `../${path.basename(outside)}/*.txt` }, ctx);
      expect(plural.output).toContain('2 matches outside the workspace hidden');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('search error paths', () => {
  it('glob rejects a missing base path', async () => {
    await expect(globTool.execute({ pattern: '**/*', path: 'missing-dir' }, ctx)).rejects.toThrow(
      /does not exist in the workspace/,
    );
  });

  it('glob rejects a base path that is a file', async () => {
    fs.writeFileSync(path.join(workspace, 'file.txt'), 'x');
    await expect(globTool.execute({ pattern: '*', path: 'file.txt' }, ctx)).rejects.toThrow(
      /is not a directory/,
    );
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'glob and grep surface unreadable-base scan failures from the glob engine',
    async () => {
      // fast-glob tolerates malformed patterns, but an unreadable base
      // directory makes its scan throw, which both tools wrap.
      fs.mkdirSync(path.join(workspace, 'locked'));
      fs.writeFileSync(path.join(workspace, 'locked/a.txt'), 'x');
      fs.chmodSync(path.join(workspace, 'locked'), 0o000);
      try {
        await expect(globTool.execute({ pattern: '**/*', path: 'locked' }, ctx)).rejects.toThrow(
          /Invalid glob pattern/,
        );
        await expect(
          grepTool.execute({ pattern: 'x', glob: '**/*.txt', path: 'locked' }, ctx),
        ).rejects.toThrow(/Invalid glob filter/);
      } finally {
        fs.chmodSync(path.join(workspace, 'locked'), 0o755);
      }
    },
  );

  it('grep rejects a base path that escapes through a symlink', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-search-out-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'needle');
      fs.symlinkSync(outsideDir, path.join(workspace, 'escape'), 'dir');
      await expect(grepTool.execute({ pattern: 'needle', path: 'escape' }, ctx)).rejects.toThrow(
        /resolves outside the session workspace through a symlink/,
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('glob reports a single broken symlink with the singular note', async () => {
    fs.writeFileSync(path.join(workspace, 'real.txt'), 'x');
    fs.symlinkSync(path.join(workspace, 'nope.txt'), path.join(workspace, 'dangling.txt'));
    const result = await globTool.execute({ pattern: '**/*' }, ctx);
    expect(result.output).toContain('real.txt');
    expect(result.output).toContain('[1 broken symlink match hidden]');
    expect(result.output).not.toContain('dangling.txt');
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'grep walk skips an unreadable directory and still searches the rest',
    async () => {
      fs.mkdirSync(path.join(workspace, 'locked'));
      fs.writeFileSync(path.join(workspace, 'locked/secret.txt'), 'needle');
      fs.writeFileSync(path.join(workspace, 'ok.txt'), 'needle\n');
      fs.chmodSync(path.join(workspace, 'locked'), 0o000);
      try {
        const result = await grepTool.execute({ pattern: 'needle' }, ctx);
        expect(result.output).toContain('ok.txt:1: needle');
        expect(result.output).not.toContain('secret.txt');
      } finally {
        fs.chmodSync(path.join(workspace, 'locked'), 0o755);
      }
    },
  );

  it('grep glob filter drops a file whose lstat fails', async () => {
    fs.writeFileSync(path.join(workspace, 'gone.txt'), 'needle\n');
    fs.writeFileSync(path.join(workspace, 'kept.txt'), 'needle\n');
    const original = fs.lstatSync;
    let goneCalls = 0;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
      if (String(target).endsWith('gone.txt')) {
        goneCalls += 1;
        throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
      }
      return (original as (...a: unknown[]) => fs.Stats)(target);
    }) as typeof fs.lstatSync);
    try {
      const result = await grepTool.execute({ pattern: 'needle', glob: '**/*.txt' }, ctx);
      expect(spy).toHaveBeenCalled();
      expect(goneCalls).toBe(1);
      expect(result.output).toContain('kept.txt:1: needle');
      expect(result.output).not.toContain('gone.txt');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('search default-path error messages', () => {
  it('glob reports a missing default base with the dot path', async () => {
    const missingCtx: ToolContext = {
      ...ctx,
      workspace: path.join(workspace, 'no-such-workspace'),
    };
    await expect(globTool.execute({ pattern: '**/*' }, missingCtx)).rejects.toThrow(
      /Path "\." does not exist in the workspace/,
    );
  });

  it('grep reports a missing default base with the dot path', async () => {
    const missingCtx: ToolContext = {
      ...ctx,
      workspace: path.join(workspace, 'no-such-workspace'),
    };
    await expect(grepTool.execute({ pattern: 'x' }, missingCtx)).rejects.toThrow(
      /Path "\." does not exist in the workspace/,
    );
  });

  it('glob reports multiple broken symlinks with the plural note', async () => {
    fs.writeFileSync(path.join(workspace, 'real.txt'), 'x');
    fs.symlinkSync(path.join(workspace, 'nope-1.txt'), path.join(workspace, 'dangling-1.txt'));
    fs.symlinkSync(path.join(workspace, 'nope-2.txt'), path.join(workspace, 'dangling-2.txt'));
    const result = await globTool.execute({ pattern: '**/*' }, ctx);
    expect(result.output).toContain('[2 broken symlink matches hidden]');
    expect(result.output).not.toContain('dangling-1.txt');
    expect(result.output).not.toContain('dangling-2.txt');
  });
});
