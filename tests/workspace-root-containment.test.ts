import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInsideOrEqual, listWorkspaceEntries, resolveInsideWorkspace } from '@/lib/workspace';

let dir: string;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('workspace containment at the filesystem root', () => {
  it('resolves nested existing paths from a root workspace', () => {
    expect(isPathInsideOrEqual('/', '/etc/hosts')).toBe(true);
    expect(resolveInsideWorkspace('/', 'etc')).toBe(path.resolve('/etc'));
    expect(() => listWorkspaceEntries('/', 'etc')).not.toThrow();
  });

  it('still rejects relative escapes and symlink escapes for normal workspaces', () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-root-contain-')));
    const workspace = path.join(dir, 'ws');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    fs.symlinkSync(outside, path.join(workspace, 'escape'), 'dir');

    expect(() => resolveInsideWorkspace(workspace, '../outside/secret.txt')).toThrow(
      /outside the session workspace/,
    );
    expect(() => resolveInsideWorkspace(workspace, 'escape/secret.txt')).toThrow(
      /outside the session workspace/,
    );
    expect(isPathInsideOrEqual(workspace, workspace)).toBe(true);
  });
});
