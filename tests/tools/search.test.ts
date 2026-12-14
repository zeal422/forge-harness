import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
