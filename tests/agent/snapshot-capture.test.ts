import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureSnapshotState, diffSnapshot } from '@/lib/agent/snapshots';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-'));
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'hello');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('captureSnapshotState', () => {
  it('records unknown content when stat fails mid-capture', () => {
    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('vanished');
    });
    const capture = captureSnapshotState(workspace);
    expect(capture.contents.get('a.txt')).toBeNull();
    expect(capture.hashes.get('a.txt')).toBeNull();
    expect(capture.totalBytes).toBe(0);
  });

  it('captures readable file content and hashes it', () => {
    const capture = captureSnapshotState(workspace);
    expect(capture.contents.get('a.txt')).toBe('hello');
    expect(capture.hashes.get('a.txt')).not.toBeNull();
    expect(capture.totalBytes).toBe(Buffer.byteLength('hello', 'utf8'));
  });
});

describe('snapshot capture resilience', () => {
  it('skips directories that cannot be read during the walk', (ctx) => {
    const locked = path.join(workspace, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'x.txt'), 'x');
    fs.chmodSync(locked, 0o000);
    try {
      // Permission bits are advisory for root: where the locked directory
      // is still readable, the premise of this test does not hold.
      let readable = true;
      try {
        fs.readdirSync(locked);
      } catch {
        readable = false;
      }
      if (readable) ctx.skip('Directory permissions are bypassed for this UID.');
      const capture = captureSnapshotState(workspace);
      expect(capture.hashes.has('locked/x.txt')).toBe(false);
      expect(capture.hashes.get('a.txt')).not.toBeNull();
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it('records null hashes for unreadable files and reports them once gone', () => {
    const file = path.join(workspace, 'secret.txt');
    fs.writeFileSync(file, 's');
    fs.chmodSync(file, 0o000);
    const before = captureSnapshotState(workspace);
    expect(before.hashes.get('secret.txt')).toBeNull();
    expect(before.contents.get('secret.txt')).toBeNull();
    fs.chmodSync(file, 0o644);
    fs.rmSync(file);
    const diff = diffSnapshot(before, workspace);
    const gone = diff.changed.find((entry) => entry.path === 'secret.txt');
    expect(gone).toMatchObject({ existed: true, content: null });
  });
});
