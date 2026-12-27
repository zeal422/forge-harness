import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { editFileTool, listDirTool, readFileTool, writeFileTool } from '@/lib/tools/fs';
import { ToolInputError } from '@/lib/tools/types';
import type { ToolContext } from '@/lib/tools/types';

let workspace: string;
let ctx: ToolContext;

function makeContext(): ToolContext {
  return {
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
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fs-'));
  ctx = makeContext();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('write_file', () => {
  it('creates nested files and returns a diff', async () => {
    const result = await writeFileTool.execute(
      { path: 'src/deep/file.txt', content: 'hello\nworld' },
      ctx,
    );
    expect(fs.readFileSync(path.join(workspace, 'src/deep/file.txt'), 'utf8')).toBe('hello\nworld');
    expect(result.output).toContain('Created src/deep/file.txt');
    const data = result.data as { created: boolean; diff: string };
    expect(data.created).toBe(true);
    expect(data.diff).toContain('+++ src/deep/file.txt');
  });

  it('refuses paths outside the workspace', async () => {
    await expect(
      writeFileTool.execute({ path: '../escape.txt', content: 'nope' }, ctx),
    ).rejects.toThrow(/outside the session workspace/);
    expect(fs.existsSync(path.join(workspace, '../escape.txt'))).toBe(false);
  });

  it('rejects content over the size limit', async () => {
    await expect(
      writeFileTool.execute({ path: 'big.txt', content: 'x'.repeat(2_000_001) }, ctx),
    ).rejects.toThrow(/2 MB/);
  });

  it('overwrites a huge existing file without loading it for a diff', async () => {
    fs.writeFileSync(path.join(workspace, 'huge.txt'), 'x'.repeat(3_000_000));
    const result = await writeFileTool.execute({ path: 'huge.txt', content: 'small' }, ctx);
    expect(result.output).toContain('Overwrote huge.txt');
    expect((result.data as { diff?: string }).diff).toBeUndefined();
    expect(fs.readFileSync(path.join(workspace, 'huge.txt'), 'utf8')).toBe('small');
  });
});

describe('read_file', () => {
  it('reads with line numbers and honours offset/limit', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'one\ntwo\nthree\nfour\n');
    const result = await readFileTool.execute({ path: 'a.txt', offset: 2, limit: 2 }, ctx);
    expect(result.output).toContain('2\ttwo');
    expect(result.output).toContain('3\tthree');
    expect(result.output).not.toContain('four');
    const data = result.data as { totalLines: number; startLine: number; endLine: number };
    expect(data).toMatchObject({ totalLines: 4, startLine: 2, endLine: 3 });
  });

  it('rejects offsets past the end and supports aliases', async () => {
    fs.writeFileSync(path.join(workspace, 'tiny.txt'), 'only\n');
    await expect(readFileTool.execute({ path: 'tiny.txt', offset: 5 }, ctx)).rejects.toThrow(
      /beyond the end/,
    );
    const empty = path.join(workspace, 'empty.txt');
    fs.writeFileSync(empty, '');
    const emptyRead = await readFileTool.execute({ path: 'empty.txt' }, ctx);
    expect((emptyRead.data as { totalLines: number }).totalLines).toBe(1);
    expect((emptyRead.data as { content: string }).content).toBe('1\t\n');
    const aliased = await writeFileTool.execute(
      { file_path: 'alias.txt', content: 'via alias' } as never,
      ctx,
    );
    expect(aliased.output).toContain('Created alias.txt');
    const read = await readFileTool.execute({ file_path: 'alias.txt' } as never, ctx);
    expect(read.output).toContain('via alias');
  });

  it('lists explicit paths and files', async () => {
    fs.mkdirSync(path.join(workspace, 'dir'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'dir', 'inner.txt'), 'i');
    const listing = await listDirTool.execute({ path: 'dir' }, ctx);
    expect(listing.output).toContain('inner.txt');
    await expect(listDirTool.execute({ path: 'nope-missing' }, ctx)).rejects.toThrow(
      ToolInputError,
    );
  });

  it('omits the size suffix for entries whose stat fails', async () => {
    fs.writeFileSync(path.join(workspace, 'real.txt'), 'hello');
    fs.symlinkSync('missing-target', path.join(workspace, 'broken-link'));
    const listing = await listDirTool.execute({ path: '.' }, ctx);
    const lines = listing.output.split('\n');
    expect(lines).toContain('broken-link');
    expect(lines).toContain('real.txt  (5 bytes)');
  });

  it('propagates non-workspace errors when listing an unreadable directory', async () => {
    // Inject EACCES instead of relying on chmod: runners with permission
    // bypass (root) would otherwise read straight through the lock.
    const locked = path.join(workspace, 'locked');
    fs.mkdirSync(locked, { recursive: true });
    const original = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (String(target).endsWith('locked')) {
        const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return (original as (...args: unknown[]) => unknown).call(fs, target, ...rest);
    }) as typeof fs.readdirSync);
    try {
      await expect(listDirTool.execute({ path: 'locked' }, ctx)).rejects.toThrow(/EACCES/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects files above the read size limit', async () => {
    fs.writeFileSync(path.join(workspace, 'huge.txt'), 'x'.repeat(5_000_001));
    await expect(readFileTool.execute({ path: 'huge.txt' }, ctx)).rejects.toThrow(/5 MB/);
  });

  it('truncates very large reads and rejects directories', async () => {
    fs.writeFileSync(path.join(workspace, 'big.txt'), 'z'.repeat(60_000));
    const big = await readFileTool.execute({ path: 'big.txt' }, ctx);
    expect((big.data as { truncated: boolean }).truncated).toBe(true);
    expect(big.output).toContain('output truncated');

    await expect(readFileTool.execute({ path: '.' }, ctx)).rejects.toThrow(/not a regular file/);
  });

  it('returns an empty diff when rewriting identical content', async () => {
    fs.writeFileSync(path.join(workspace, 'same.txt'), 'same');
    const result = await writeFileTool.execute({ path: 'same.txt', content: 'same' }, ctx);
    expect(result.output).toContain('Overwrote same.txt');
    expect((result.data as { diff?: string }).diff).toBeUndefined();
  });

  it('rejects missing files and binary files', async () => {
    await expect(readFileTool.execute({ path: 'missing.txt' }, ctx)).rejects.toThrow(/not found/i);
    fs.writeFileSync(path.join(workspace, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
    await expect(readFileTool.execute({ path: 'bin.dat' }, ctx)).rejects.toThrow(/binary/i);
  });

  it('rejects symlink escapes', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(outside, path.join(workspace, 'link'));
    await expect(readFileTool.execute({ path: 'link/secret.txt' }, ctx)).rejects.toThrow(
      /outside the session workspace/,
    );
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('edit_file', () => {
  it('rejects oversized replacement strings', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'x');
    await expect(
      editFileTool.execute(
        { path: 'a.txt', oldString: 'x', newString: 'y'.repeat(1_000_001) },
        ctx,
      ),
    ).rejects.toThrow(/newString exceeds/);
    await expect(
      editFileTool.execute(
        { path: 'a.txt', oldString: 'y'.repeat(1_000_001), newString: 'x' },
        ctx,
      ),
    ).rejects.toThrow(/oldString exceeds/);
  });

  it('rejects an empty oldString with or without replaceAll', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'alpha beta');
    await expect(
      editFileTool.execute({ path: 'a.txt', oldString: '', newString: 'x' }, ctx),
    ).rejects.toThrow(/oldString must not be empty/);
    await expect(
      editFileTool.execute({ path: 'a.txt', oldString: '', newString: 'x', replaceAll: true }, ctx),
    ).rejects.toThrow(/oldString must not be empty/);
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('alpha beta');
  });

  it('rejects an edit whose result would exceed the size limit', async () => {
    fs.writeFileSync(path.join(workspace, 'wide.txt'), 'a'.repeat(1_500_000));
    await expect(
      editFileTool.execute(
        { path: 'wide.txt', oldString: 'a', newString: 'ab', replaceAll: true },
        ctx,
      ),
    ).rejects.toThrow(/above the 2 MB limit/);
    expect(fs.statSync(path.join(workspace, 'wide.txt')).size).toBe(1_500_000);
  });

  it('rejects files above the edit size limit', async () => {
    fs.writeFileSync(path.join(workspace, 'huge.txt'), 'x'.repeat(2_000_001));
    await expect(
      editFileTool.execute({ path: 'huge.txt', oldString: 'x', newString: 'y' }, ctx),
    ).rejects.toThrow(/2 MB/);
  });

  it('replaces a unique string and returns a diff', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'alpha\nbeta\ngamma\n');
    const result = await editFileTool.execute(
      { path: 'a.txt', oldString: 'beta', newString: 'BETA' },
      ctx,
    );
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toContain('BETA');
    expect(result.output).toContain('replaced 1 occurrence');
    const data = result.data as { diff: string; occurrences: number };
    expect(data.occurrences).toBe(1);
    expect(data.diff).toContain('-beta');
    expect(data.diff).toContain('+BETA');
  });

  it('applies replace_all through the snake_case alias', async () => {
    fs.writeFileSync(path.join(workspace, 'multi.txt'), 'dup\ndup\n');
    const result = await editFileTool.execute(
      { file_path: 'multi.txt', old_string: 'dup', new_string: 'uniq', replace_all: true } as never,
      ctx,
    );
    expect(fs.readFileSync(path.join(workspace, 'multi.txt'), 'utf8')).toBe('uniq\nuniq\n');
    expect(result.output).toContain('replaced 2 occurrences');
  });

  it('rejects schema violations for reads and writes', async () => {
    await expect(readFileTool.execute({ path: 123 } as never, ctx)).rejects.toThrow(ToolInputError);
    await expect(writeFileTool.execute({ path: 'no-content.txt' } as never, ctx)).rejects.toThrow(
      ToolInputError,
    );
    const empty = await writeFileTool.execute({ path: 'empty-new.txt', content: '' }, ctx);
    expect(empty.output).toContain('0 lines');
  });

  it('requires a unique match unless replaceAll is set', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'x\nx\n');
    await expect(
      editFileTool.execute({ path: 'a.txt', oldString: 'x', newString: 'y' }, ctx),
    ).rejects.toThrow(/matches 2 times/);
    const result = await editFileTool.execute(
      { path: 'a.txt', oldString: 'x', newString: 'y', replaceAll: true },
      ctx,
    );
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('y\ny\n');
    expect(result.output).toContain('replaced 2 occurrences');
  });

  it('accepts snake_case argument aliases', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'one\n');
    const result = await editFileTool.execute(
      { file_path: 'a.txt', old_string: 'one', new_string: 'two' } as never,
      ctx,
    );
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('two\n');
    expect(result.output).toContain('replaced 1 occurrence');
  });

  it('fails when the old string is missing or identical', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'hello\n');
    await expect(
      editFileTool.execute({ path: 'a.txt', oldString: 'nope', newString: 'x' }, ctx),
    ).rejects.toThrow(/not found/);
    await expect(
      editFileTool.execute({ path: 'a.txt', oldString: 'hello', newString: 'hello' }, ctx),
    ).rejects.toThrow(/identical/);
  });
});

describe('list_dir', () => {
  it('sorts directories first and hides noise folders', async () => {
    fs.mkdirSync(path.join(workspace, 'node_modules/pkg'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'z.txt'), 'z');
    const result = await listDirTool.execute({}, ctx);
    const lines = result.output.split('\n');
    expect(lines[0]).toBe('src/');
    expect(lines[1]).toContain('z.txt');
    expect(result.output).not.toContain('node_modules');
  });

  it('lists an empty directory with a placeholder', async () => {
    fs.mkdirSync(path.join(workspace, 'empty'));
    const result = await listDirTool.execute({ path: 'empty' }, ctx);
    expect(result.output).toBe('(empty directory)');
  });

  it('honors the file_path alias like the other file tools', async () => {
    fs.mkdirSync(path.join(workspace, 'aliased'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'aliased', 'inside.txt'), 'x');
    fs.writeFileSync(path.join(workspace, 'root.txt'), 'root');
    const result = await listDirTool.execute({ file_path: 'aliased' }, ctx);
    expect(result.output).toContain('inside.txt');
    expect(result.output).not.toContain('root.txt');
    // path still wins when both are present.
    const both = await listDirTool.execute({ path: 'aliased', file_path: 'missing' }, ctx);
    expect(both.output).toContain('inside.txt');
  });
});

describe('edit_file guards', () => {
  it('rejects identical old and new strings', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'same');
    await expect(
      editFileTool.execute({ path: 'a.txt', oldString: 'same', newString: 'same' }, ctx),
    ).rejects.toThrow(/identical/);
  });
});

describe('edit_file missing targets', () => {
  it('rejects edits against files that do not exist', async () => {
    await expect(
      editFileTool.execute({ path: 'ghost.txt', oldString: 'a', newString: 'b' }, ctx),
    ).rejects.toThrow(/File not found/);
  });
});
