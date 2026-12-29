import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enumerateDirectoryBounded, readBoundedHeadFile } from '@/lib/agent/bounded-io';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bounded-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('readBoundedHeadFile failure and tail handling', () => {
  it('returns an error result when fstat fails on the opened file', () => {
    const dir = tempDir();
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'hello');
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(() => {
      throw new Error('fstat boom');
    });
    const read = readBoundedHeadFile(file, 100);
    expect(read).toMatchObject({ kind: 'error', message: 'fstat boom' });
  });

  it('returns the bounded head unchanged when it is all UTF-8 continuation bytes', () => {
    const dir = tempDir();
    const file = path.join(dir, 'bin.dat');
    fs.writeFileSync(file, Buffer.alloc(64, 0x80));
    const read = readBoundedHeadFile(file, 2);
    expect(read.kind).toBe('ok');
    if (read.kind === 'ok') {
      expect(read.truncated).toBe(true);
      expect(read.byteLength).toBe(2);
      expect(read.text).toBe('\ufffd\ufffd');
    }
  });
});

describe('enumerateDirectoryBounded failure handling', () => {
  it('returns an error result when fstat fails on the opened directory', () => {
    const dir = tempDir();
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(() => {
      throw new Error('dir fstat boom');
    });
    const result = enumerateDirectoryBounded(dir, dir, 10);
    expect(result).toMatchObject({ kind: 'error', message: 'dir fstat boom' });
  });
});
