import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  captureSnapshotState,
  diffSnapshot,
  restoreSnapshotFiles,
  SNAPSHOT_MAX_FILE_BYTES,
} from '@/lib/agent/snapshots';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function write(rel: string, content: string): void {
  const full = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function read(rel: string): string {
  return fs.readFileSync(path.join(workspace, rel), 'utf8');
}

describe('captureSnapshotState', () => {
  it('hashes every file including nested ones', () => {
    write('a.txt', 'alpha');
    write('src/deep/b.txt', 'beta');
    const capture = captureSnapshotState(workspace);
    expect([...capture.hashes.keys()].sort()).toEqual(['a.txt', 'src/deep/b.txt']);
    expect(capture.hashes.get('a.txt')).not.toBeNull();
  });

  it('skips noise directories', () => {
    write('node_modules/pkg/index.js', 'x');
    write('.git/config', 'y');
    write('real.txt', 'z');
    const capture = captureSnapshotState(workspace);
    expect([...capture.hashes.keys()]).toEqual(['real.txt']);
  });

  it('marks oversized files as non-restorable but keeps their hash null', () => {
    write('big.bin', 'x'.repeat(SNAPSHOT_MAX_FILE_BYTES + 1));
    write('small.txt', 'ok');
    const capture = captureSnapshotState(workspace);
    expect(capture.contents.get('big.bin')).toBeNull();
    expect(capture.contents.get('small.txt')).toBe('ok');
  });
});

describe('diffSnapshot', () => {
  it('detects modified, created and deleted files with before-content', () => {
    write('keep.txt', 'same');
    write('edit.txt', 'before');
    write('gone.txt', 'was here');
    const before = captureSnapshotState(workspace);

    write('edit.txt', 'after');
    fs.rmSync(path.join(workspace, 'gone.txt'));
    write('new.txt', 'brand new');

    const diff = diffSnapshot(before, workspace);
    const byPath = new Map(diff.changed.map((file) => [file.path, file]));
    expect(byPath.size).toBe(3);
    expect(byPath.get('edit.txt')).toEqual({ path: 'edit.txt', existed: true, content: 'before' });
    expect(byPath.get('gone.txt')).toEqual({
      path: 'gone.txt',
      existed: true,
      content: 'was here',
    });
    expect(byPath.get('new.txt')).toEqual({ path: 'new.txt', existed: false, content: null });
    expect(byPath.has('keep.txt')).toBe(false);
  });

  it('reports nothing when the workspace is untouched', () => {
    write('a.txt', 'stable');
    const before = captureSnapshotState(workspace);
    const diff = diffSnapshot(before, workspace);
    expect(diff.changed).toEqual([]);
  });
});

describe('restoreSnapshotFiles', () => {
  it('restores previous content, deletes created files, and reports skips', () => {
    write('edit.txt', 'before');
    write('created.txt', 'temporary');
    fs.rmSync(path.join(workspace, 'edit.txt'));

    const report = restoreSnapshotFiles(workspace, [
      { path: 'edit.txt', existed: true, content: 'before' },
      { path: 'created.txt', existed: false, content: null },
      { path: 'missing.txt', existed: true, content: null }, // capped at capture time
      { path: '../escape.txt', existed: true, content: 'nope' }, // outside workspace
    ]);

    expect(report.restored).toBe(1);
    expect(report.removed).toBe(1);
    expect(report.skipped).toEqual(['missing.txt']);
    expect(fs.existsSync(path.join(workspace, 'created.txt'))).toBe(false);
    expect(read('edit.txt')).toBe('before');
    expect(fs.existsSync(path.resolve(workspace, '../escape.txt'))).toBe(false);
  });

  it('restores root-level and nested files when the workspace root was deleted', () => {
    const goneRoot = path.join(workspace, 'gone-root');
    const report = restoreSnapshotFiles(goneRoot, [
      { path: 'a.txt', existed: true, content: 'root level' },
      { path: 'sub/b.txt', existed: true, content: 'nested' },
    ]);
    expect(report).toEqual({ restored: 2, removed: 0, skipped: [] });
    expect(fs.readFileSync(path.join(goneRoot, 'a.txt'), 'utf8')).toBe('root level');
    expect(fs.readFileSync(path.join(goneRoot, 'sub', 'b.txt'), 'utf8')).toBe('nested');
  });

  it('refuses to restore or delete through a symlinked workspace root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-rootlink-'));
    fs.writeFileSync(path.join(outside, 'victim.txt'), 'outside original');
    const linkedRoot = path.join(workspace, 'linked-root');
    fs.symlinkSync(outside, linkedRoot, 'dir');
    const report = restoreSnapshotFiles(linkedRoot, [
      { path: 'pwned.txt', existed: true, content: 'written outside' },
      { path: 'victim.txt', existed: false, content: null },
    ]);
    expect(report).toEqual({
      restored: 0,
      removed: 0,
      skipped: ['pwned.txt', 'victim.txt'],
    });
    expect(fs.existsSync(path.join(outside, 'pwned.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('outside original');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('skips entries under a substituted symlink parent even inside the workspace', () => {
    fs.mkdirSync(path.join(workspace, 'other'));
    fs.writeFileSync(path.join(workspace, 'other', 'victim.txt'), 'other original');
    fs.symlinkSync(path.join(workspace, 'other'), path.join(workspace, 'linkdir'), 'dir');
    const report = restoreSnapshotFiles(workspace, [
      { path: 'linkdir/new.txt', existed: true, content: 'must not land in other' },
      { path: 'linkdir/victim.txt', existed: false, content: null },
    ]);
    expect(report).toEqual({
      restored: 0,
      removed: 0,
      skipped: ['linkdir/new.txt', 'linkdir/victim.txt'],
    });
    expect(fs.existsSync(path.join(workspace, 'other', 'new.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'other', 'victim.txt'), 'utf8')).toBe(
      'other original',
    );
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'preserves the original entry when the replacement write fails',
    () => {
      const dir = path.join(workspace, 'sealed');
      fs.mkdirSync(dir);
      write('sealed/file.txt', 'original content');
      fs.chmodSync(dir, 0o500);
      try {
        const report = restoreSnapshotFiles(workspace, [
          { path: 'sealed/file.txt', existed: true, content: 'replacement' },
        ]);
        expect(report).toEqual({ restored: 0, removed: 0, skipped: ['sealed/file.txt'] });
        expect(fs.readFileSync(path.join(dir, 'file.txt'), 'utf8')).toBe('original content');
        expect(fs.readdirSync(dir)).toEqual(['file.txt']);
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    },
  );

  it('preserves the original entry when temp writes make no progress', () => {
    write('file.txt', 'original content');
    const spy = vi.spyOn(fs, 'writeSync').mockReturnValue(0);
    try {
      const report = restoreSnapshotFiles(workspace, [
        { path: 'file.txt', existed: true, content: 'replacement' },
      ]);
      expect(report).toEqual({ restored: 0, removed: 0, skipped: ['file.txt'] });
      expect(read('file.txt')).toBe('original content');
      expect(fs.readdirSync(workspace)).toEqual(['file.txt']);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses to write through a symlinked parent directory', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-out-'));
    fs.symlinkSync(outside, path.join(workspace, 'linkdir'));
    const report = restoreSnapshotFiles(workspace, [
      { path: 'linkdir/created.txt', existed: true, content: 'attacker content' },
    ]);
    expect(report.restored).toBe(0);
    expect(report.skipped).toEqual(['linkdir/created.txt']);
    expect(fs.existsSync(path.join(outside, 'created.txt'))).toBe(false);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('replaces a final-component symlink instead of writing through it', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-out-'));
    const target = path.join(outside, 'victim.txt');
    fs.writeFileSync(target, 'original');
    fs.symlinkSync(target, path.join(workspace, 'link.txt'));
    const report = restoreSnapshotFiles(workspace, [
      { path: 'link.txt', existed: true, content: 'restored' },
    ]);
    expect(report.restored).toBe(1);
    expect(read('link.txt')).toBe('restored');
    expect(fs.lstatSync(path.join(workspace, 'link.txt')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('refuses to delete through a symlinked parent directory', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-out-'));
    fs.writeFileSync(path.join(outside, 'todelete.txt'), 'keep me');
    fs.symlinkSync(outside, path.join(workspace, 'linkdir'));
    const report = restoreSnapshotFiles(workspace, [
      { path: 'linkdir/todelete.txt', existed: false, content: null },
    ]);
    expect(report.removed).toBe(0);
    expect(report.skipped).toEqual(['linkdir/todelete.txt']);
    expect(fs.readFileSync(path.join(outside, 'todelete.txt'), 'utf8')).toBe('keep me');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('replaces a hardlinked target instead of writing through the shared inode', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-out-'));
    const target = path.join(outside, 'victim.txt');
    fs.writeFileSync(target, 'original');
    fs.linkSync(target, path.join(workspace, 'linked.txt'));
    const report = restoreSnapshotFiles(workspace, [
      { path: 'linked.txt', existed: true, content: 'OVERWRITTEN' },
    ]);
    expect(report.restored).toBe(1);
    expect(read('linked.txt')).toBe('OVERWRITTEN');
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('preserves permission bits when replacing a hardlinked file', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-out-'));
    const target = path.join(outside, 'victim.txt');
    fs.writeFileSync(target, 'original');
    fs.linkSync(target, path.join(workspace, 'linked.txt'));
    fs.chmodSync(path.join(workspace, 'linked.txt'), 0o600);
    const report = restoreSnapshotFiles(workspace, [
      { path: 'linked.txt', existed: true, content: 'OVERWRITTEN' },
    ]);
    expect(report.restored).toBe(1);
    expect(fs.statSync(path.join(workspace, 'linked.txt')).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('restores permission bits masked by the umask on a hardlink replace', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-umask-'));
    const target = path.join(outside, 'victim.txt');
    fs.writeFileSync(target, 'original');
    fs.linkSync(target, path.join(workspace, 'linked.txt'));
    fs.chmodSync(path.join(workspace, 'linked.txt'), 0o666);
    const previousUmask = process.umask(0o077);
    try {
      const report = restoreSnapshotFiles(workspace, [
        { path: 'linked.txt', existed: true, content: 'OVERWRITTEN' },
      ]);
      expect(report.restored).toBe(1);
    } finally {
      process.umask(previousUmask);
    }
    expect(fs.statSync(path.join(workspace, 'linked.txt')).mode & 0o777).toBe(0o666);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('skips a FIFO target instead of blocking on write', () => {
    execFileSync('mkfifo', [path.join(workspace, 'pipe.txt')]);
    const report = restoreSnapshotFiles(workspace, [
      { path: 'pipe.txt', existed: true, content: 'x' },
    ]);
    expect(report).toEqual({ restored: 0, removed: 0, skipped: ['pipe.txt'] });
  });

  it('skips empty and dot restore paths without touching the workspace', () => {
    write('keep.txt', 'keep');
    // Both branches: delete entries (existed false) and restore entries
    // (existed true with content) must leave the workspace untouched.
    const report = restoreSnapshotFiles(workspace, [
      { path: '', existed: false, content: null },
      { path: '.', existed: false, content: null },
      { path: '', existed: true, content: 'must not land anywhere' },
      { path: '.', existed: true, content: 'must not land anywhere' },
    ]);
    expect(report).toEqual({ restored: 0, removed: 0, skipped: [] });
    expect(read('keep.txt')).toBe('keep');
    expect(fs.readdirSync(workspace)).toEqual(['keep.txt']);
  });

  it('does not count a missing delete target as removed', () => {
    const report = restoreSnapshotFiles(workspace, [
      { path: 'never-existed.txt', existed: false, content: null },
    ]);
    expect(report).toEqual({ restored: 0, removed: 0, skipped: [] });
  });

  it('unlinks a final symlink on delete without touching its target', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-out-'));
    const target = path.join(outside, 'victim.txt');
    fs.writeFileSync(target, 'original');
    fs.symlinkSync(target, path.join(workspace, 'link.txt'));
    const report = restoreSnapshotFiles(workspace, [
      { path: 'link.txt', existed: false, content: null },
    ]);
    expect(report.removed).toBe(1);
    expect(fs.existsSync(path.join(workspace, 'link.txt'))).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('snapshot caps and failure paths', () => {
  it('stops recording contents once the byte budget is exhausted', () => {
    // 40 files of 240KB (under the per-file cap) clear the 8MB content budget.
    for (let i = 0; i < 40; i += 1) {
      write(`bulk-${i}.bin`, 'x'.repeat(240 * 1024));
    }
    const capture = captureSnapshotState(workspace);
    expect(capture.hashes.size).toBe(40);
    const contents = [...capture.contents.values()];
    expect(contents.some((content) => content !== null)).toBe(true);
    const nulls = contents.filter((content) => content === null);
    expect(nulls.length).toBeGreaterThan(0);
    expect(capture.totalBytes).toBeGreaterThan(8 * 1024 * 1024);
  });

  it('tolerates unreadable files and directories', () => {
    fs.mkdirSync(path.join(workspace, 'sealed'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'sealed', 'inside.txt'), 'hidden', 'utf8');
    fs.writeFileSync(path.join(workspace, 'locked.txt'), 'locked', 'utf8');
    fs.chmodSync(path.join(workspace, 'sealed'), 0o000);
    fs.chmodSync(path.join(workspace, 'locked.txt'), 0o000);
    try {
      const capture = captureSnapshotState(workspace);
      // Unreadable entries are marked non-restorable but never crash the walk.
      expect(capture.contents.get('locked.txt')).toBeNull();
      expect(capture.hashes.get('locked.txt')).toBeNull();
    } finally {
      fs.chmodSync(path.join(workspace, 'sealed'), 0o755);
      fs.chmodSync(path.join(workspace, 'locked.txt'), 0o644);
    }
  });

  it('ignores restore paths that escape the workspace', () => {
    const report = restoreSnapshotFiles(workspace, [
      { path: 'a/../../escape', existed: true, content: 'outside' },
    ]);
    expect(report).toEqual({ restored: 0, removed: 0, skipped: [] });
    expect(fs.existsSync(path.resolve(workspace, '../escape'))).toBe(false);
  });

  it('reports skips when a created file cannot be removed', () => {
    fs.mkdirSync(path.join(workspace, 'vault'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'vault', 'doomed'), { recursive: true });
    fs.chmodSync(path.join(workspace, 'vault'), 0o555);
    try {
      const report = restoreSnapshotFiles(workspace, [
        { path: 'vault/doomed', existed: false, content: null },
      ]);
      expect(report.removed).toBe(0);
      expect(report.skipped).toEqual(['vault/doomed']);
    } finally {
      fs.chmodSync(path.join(workspace, 'vault'), 0o755);
    }
  });

  it('reports skips when a restore target cannot be written', () => {
    fs.mkdirSync(path.join(workspace, 'blocked'), { recursive: true });
    const report = restoreSnapshotFiles(workspace, [
      // `blocked` is a directory: writing the file under that name fails.
      { path: 'blocked', existed: true, content: 'impossible' },
    ]);
    expect(report.restored).toBe(0);
    expect(report.skipped).toEqual(['blocked']);
  });
});

describe('snapshot branch arms', () => {
  it('stops listing files at the snapshot budget', () => {
    for (let index = 0; index < 401; index += 1) {
      write(`f${index}.txt`, 'x');
    }
    const capture = captureSnapshotState(workspace);
    expect(capture.hashes.size).toBe(400);
  });

  it('skips non-regular files while listing', () => {
    write('real.txt', 'real');
    execFileSync('mkfifo', [path.join(workspace, 'pipe')]);
    const capture = captureSnapshotState(workspace);
    expect([...capture.hashes.keys()]).toEqual(['real.txt']);
  });

  it('reports a file replaced by oversized content as changed', () => {
    write('grow.txt', 'small');
    const before = captureSnapshotState(workspace);
    write('grow.txt', 'x'.repeat(SNAPSHOT_MAX_FILE_BYTES + 1));
    const diff = diffSnapshot(before, workspace);
    expect(diff.changed.map((entry) => entry.path)).toEqual(['grow.txt']);
    expect(diff.changed[0]!.content).toBe('small');
  });

  it('skips deleted files whose capture has neither hash nor content', () => {
    const before = {
      hashes: new Map<string, string | null>([['gone.txt', null]]),
      contents: new Map<string, string | null>(),
      totalBytes: 0,
    };
    const diff = diffSnapshot(before, workspace);
    expect(diff.changed).toEqual([]);
  });
});

describe('restoreSnapshotFiles parent verification races', () => {
  it('skips a write entry whose validated parent realpath escapes the workspace', () => {
    const dir = path.join(workspace, 'sub');
    fs.mkdirSync(dir, { recursive: true });
    const original = fs.realpathSync;
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (path.resolve(String(target)) === dir) return '/tmp/forge-elsewhere-parent';
      return (original as (...a: unknown[]) => string)(target);
    }) as typeof fs.realpathSync);
    try {
      const report = restoreSnapshotFiles(workspace, [
        { path: 'sub/new.txt', existed: true, content: 'new content' },
      ]);
      expect(report.restored).toBe(0);
      expect(report.skipped).toEqual(['sub/new.txt']);
      expect(fs.existsSync(path.join(dir, 'new.txt'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips a delete entry whose parent realpath escapes the workspace', () => {
    write('sub/gone.txt', 'to delete');
    const dir = path.join(workspace, 'sub');
    const original = fs.realpathSync;
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((target: fs.PathLike) => {
      if (path.resolve(String(target)) === dir) return '/tmp/forge-elsewhere-parent';
      return (original as (...a: unknown[]) => string)(target);
    }) as typeof fs.realpathSync);
    try {
      const report = restoreSnapshotFiles(workspace, [
        { path: 'sub/gone.txt', existed: false, content: null },
      ]);
      expect(report.removed).toBe(0);
      expect(report.skipped).toEqual(['sub/gone.txt']);
      expect(read('sub/gone.txt')).toBe('to delete');
    } finally {
      spy.mockRestore();
    }
  });

  it('retries the next temp candidate after an exclusive-create collision', () => {
    write('file.txt', 'original');
    const original = fs.openSync;
    const candidates: string[] = [];
    let sentinel: string | null = null;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((...args: unknown[]) => {
      const candidate = String(args[0]);
      if (candidate.includes('.forge-restore-')) {
        candidates.push(candidate);
        if (sentinel === null) {
          // Occupy the first candidate for real, then report the clash
          // the way an exclusive create against it would.
          sentinel = candidate;
          fs.writeFileSync(candidate, 'sentinel');
          throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        }
      }
      return (original as (...a: unknown[]) => number)(...args);
    }) as typeof fs.openSync);
    try {
      const report = restoreSnapshotFiles(workspace, [
        { path: 'file.txt', existed: true, content: 'replacement' },
      ]);
      expect(report.restored).toBe(1);
      expect(read('file.txt')).toBe('replacement');
      expect(candidates.length).toBeGreaterThanOrEqual(2);
      expect(candidates[1]).not.toBe(candidates[0]);
      expect(sentinel).not.toBeNull();
      expect(fs.readFileSync(sentinel!, 'utf8')).toBe('sentinel');
    } finally {
      spy.mockRestore();
    }
  });
});
