import { beforeEach, describe, expect, it } from 'vitest';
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
