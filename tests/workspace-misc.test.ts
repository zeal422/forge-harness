import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildWorkspaceTree,
  canonicalPathKey,
  ensureWorkspace,
  getWorkspacePath,
  isBinaryFile,
  listWorkspaceEntries,
  managedWorkspacePath,
  relativeToWorkspace,
  resolveInsideWorkspace,
  resolveWorkspacesRoot,
  WorkspaceError,
} from '@/lib/workspace';
import { execFileSync } from 'node:child_process';
import { EMPTY_STATS } from '@/lib/types';
import { getStore } from '@/lib/db';
import { isDeletableScratchWorkspace, snapshotBoundWorkspace } from '@/lib/session-workspace';
import { GET as getWorkspaceFile } from '@/app/api/workspace/file/route';
import { ProviderError } from '@/lib/providers/types';
import { cx } from '@/lib/utils';

let root: string;
let workspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ws-'));
  process.env.HARNESS_WORKSPACES = root;
  workspace = ensureWorkspace(path.join(root, 'session-a'));
});

afterEach(() => {
  delete process.env.HARNESS_WORKSPACES;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('workspace paths', () => {
  it('creates workspaces under the configured root', () => {
    const created = getWorkspacePath('session-b');
    expect(created).toBe(path.join(root, 'session-b'));
    expect(fs.existsSync(created)).toBe(true);
    expect(ensureWorkspace(created)).toBe(created);
  });

  it('falls back to cwd/workspaces when the env var is unset', () => {
    delete process.env.HARNESS_WORKSPACES;
    const created = getWorkspacePath('session-c');
    expect(created).toBe(path.join(process.cwd(), 'workspaces', 'session-c'));
    expect(fs.existsSync(created)).toBe(true);
    // Remove this test's session dir, then the shared root only when it is
    // empty: parallel test workers share cwd/workspaces and may create
    // their own session dirs concurrently.
    fs.rmSync(created, { recursive: true, force: true });
    try {
      fs.rmdirSync(path.join(process.cwd(), 'workspaces'));
    } catch {
      // Other workers still have session dirs under the shared root.
    }
    process.env.HARNESS_WORKSPACES = root;
  });

  it('resolves relative paths inside the workspace', () => {
    expect(resolveInsideWorkspace(workspace, 'src/app.ts')).toBe(
      path.join(workspace, 'src/app.ts'),
    );
    expect(resolveInsideWorkspace(workspace)).toBe(workspace);
    expect(() => resolveInsideWorkspace(workspace, '../outside')).toThrow(WorkspaceError);
    expect(() => resolveInsideWorkspace(workspace, '/etc/passwd')).toThrow(WorkspaceError);
  });

  it('allows dot-prefixed names that never leave the workspace', () => {
    expect(resolveInsideWorkspace(workspace, '..config')).toBe(path.join(workspace, '..config'));
    expect(resolveInsideWorkspace(workspace, '...data')).toBe(path.join(workspace, '...data'));
    expect(resolveInsideWorkspace(workspace, 'nested/..cache')).toBe(
      path.join(workspace, 'nested', '..cache'),
    );
    expect(() => resolveInsideWorkspace(workspace, '..')).toThrow(WorkspaceError);
    expect(() => resolveInsideWorkspace(workspace, '../outside')).toThrow(WorkspaceError);
  });

  it('rejects symlink escapes but allows internal symlinks', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-out-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    fs.symlinkSync(outside, path.join(workspace, 'escape'));
    expect(() => resolveInsideWorkspace(workspace, 'escape/secret.txt')).toThrow(
      /resolves outside/,
    );

    fs.mkdirSync(path.join(workspace, 'inner'));
    fs.writeFileSync(path.join(workspace, 'inner', 'ok.txt'), 'yes');
    fs.symlinkSync(path.join(workspace, 'inner', 'ok.txt'), path.join(workspace, 'link-ok'));
    expect(resolveInsideWorkspace(workspace, 'link-ok')).toBe(path.join(workspace, 'link-ok'));
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('rejects a symlinked workspace root in resolution and creation', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ws-out-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
    const linkedRoot = path.join(root, 'linked-session');
    fs.symlinkSync(outside, linkedRoot, 'dir');
    expect(() => resolveInsideWorkspace(linkedRoot, 'secret.txt')).toThrow(WorkspaceError);
    expect(() => getWorkspacePath('linked-session')).toThrow(/symlinked workspace root/);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('computes relative display paths', () => {
    expect(relativeToWorkspace(workspace, path.join(workspace, 'a/b.txt'))).toBe(
      path.join('a', 'b.txt'),
    );
    expect(relativeToWorkspace(workspace, workspace)).toBe('.');
  });
});

describe('listWorkspaceEntries', () => {
  it('sorts directories first, hides noise, reports sizes', () => {
    fs.mkdirSync(path.join(workspace, 'src'));
    fs.writeFileSync(path.join(workspace, 'src/app.ts'), 'export {}');
    fs.writeFileSync(path.join(workspace, 'z.md'), '# hi');
    fs.mkdirSync(path.join(workspace, 'node_modules/pkg'), { recursive: true });
    const entries = listWorkspaceEntries(workspace);
    expect(entries.map((entry) => entry.name)).toEqual(['src', 'z.md']);
    expect(entries[0]).toMatchObject({ type: 'directory' });
    expect(typeof entries[0]!.size).toBe('number');
    expect(entries[1]!.size).toBe(4);
    const noisy = listWorkspaceEntries(workspace, '.', { skipNoise: false });
    expect(noisy.map((entry) => entry.name)).toContain('node_modules');
  });

  it('rejects files and propagates missing directories', () => {
    fs.writeFileSync(path.join(workspace, 'file.txt'), 'x');
    expect(() => listWorkspaceEntries(workspace, 'file.txt')).toThrow(WorkspaceError);
    expect(() => listWorkspaceEntries(workspace, 'missing-dir')).toThrow();
  });
});

describe('buildWorkspaceTree', () => {
  it('builds a nested tree with depth and entry limits', () => {
    fs.mkdirSync(path.join(workspace, 'a/b/c'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'a/b/c/deep.txt'), 'd');
    fs.writeFileSync(path.join(workspace, 'a/leaf.txt'), 'l');
    fs.writeFileSync(path.join(workspace, 'top.txt'), 't');

    const tree = buildWorkspaceTree(workspace, { maxDepth: 2, maxEntries: 20 });
    expect(tree.name).toBe('workspace');
    expect(tree.path).toBe('.');
    const a = tree.children?.find((child) => child.name === 'a');
    expect(a?.type).toBe('directory');
    expect(a?.children?.map((child) => child.name)).toContain('leaf.txt');
    expect(a?.children?.some((child) => child.name === 'b' && child.children === undefined)).toBe(
      true,
    );

    const deepTree = buildWorkspaceTree(workspace, { maxDepth: 5, maxEntries: 20 });
    const b = deepTree.children
      ?.find((child) => child.name === 'a')
      ?.children?.find((child) => child.name === 'b');
    expect(b?.children?.map((child) => child.name)).toEqual(['c']);
  });

  it('respects the maxEntries budget', () => {
    fs.writeFileSync(path.join(workspace, 'one.txt'), '1');
    fs.writeFileSync(path.join(workspace, 'two.txt'), '2');
    fs.writeFileSync(path.join(workspace, 'three.txt'), '3');
    const tree = buildWorkspaceTree(workspace, { maxEntries: 1, maxDepth: 1 });
    expect(tree.children).toHaveLength(1);
  });

  it('produces an empty tree for empty workspaces', () => {
    const tree = buildWorkspaceTree(workspace);
    expect(tree.children).toEqual([]);
  });

  it('produces an empty tree when the workspace is missing entirely', () => {
    const tree = buildWorkspaceTree(path.join(root, 'does-not-exist'));
    expect(tree.children).toEqual([]);
  });
});

describe('isBinaryFile', () => {
  it('detects binaries by extension, NUL bytes and treats text as text', () => {
    fs.writeFileSync(path.join(workspace, 'logo.png'), Buffer.from([0x89, 0x50]));
    fs.writeFileSync(path.join(workspace, 'weird.txt'), Buffer.from([0x41, 0x00, 0x42]));
    fs.writeFileSync(path.join(workspace, 'ok.txt'), 'plain text');
    expect(isBinaryFile(path.join(workspace, 'logo.png'))).toBe(true);
    expect(isBinaryFile(path.join(workspace, 'weird.txt'))).toBe(true);
    expect(isBinaryFile(path.join(workspace, 'ok.txt'))).toBe(false);
    expect(isBinaryFile(path.join(workspace, 'missing.bin'))).toBe(true);
  });
});

describe('shared constants and helpers', () => {
  it('keeps EMPTY_STATS stable', () => {
    expect(EMPTY_STATS).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    });
  });

  it('constructs provider errors with codes', () => {
    const error = new ProviderError('boom', 'deepseek', 'PROVIDER_NOT_AUTHENTICATED');
    expect(error).toBeInstanceOf(Error);
    expect(error.providerId).toBe('deepseek');
    expect(error.code).toBe('PROVIDER_NOT_AUTHENTICATED');
    expect(error.name).toBe('ProviderError');
    expect(new WorkspaceError('bad').code).toBe('WORKSPACE_ERROR');
  });

  it('merges class names with tailwind-merge', () => {
    expect(cx('px-2', 'px-4')).toBe('px-4');
    expect(cx('text-red-500', false && 'hidden', 'font-mono')).toBe('text-red-500 font-mono');
    expect(cx()).toBe('');
  });
});

describe('workspace resilience', () => {
  // Each case installs fs spies; restoring keeps the next case's "original"
  // reference from accidentally binding a previous test's mock.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls back to path.resolve when realpath is unavailable', () => {
    fs.writeFileSync(path.join(workspace, 'plain.txt'), 'x');
    vi.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('realpath unavailable');
    });
    expect(resolveInsideWorkspace(workspace, 'plain.txt')).toBe(
      path.resolve(workspace, 'plain.txt'),
    );
  });

  it('reports a null size when stat fails while listing entries', () => {
    fs.writeFileSync(path.join(workspace, 'ghost.txt'), 'x');
    const realStat = fs.statSync.bind(fs);
    vi.spyOn(fs, 'statSync').mockImplementation(((filePath: Parameters<typeof realStat>[0]) => {
      if (String(filePath).endsWith('ghost.txt')) throw new Error('vanished');
      return realStat(filePath);
    }) as typeof fs.statSync);
    const entries = listWorkspaceEntries(workspace);
    const ghost = entries.find((entry) => entry.name === 'ghost.txt');
    expect(ghost?.size).toBeNull();
  });

  it('reports a null size for entries whose stat fails inside the tree walk', () => {
    fs.writeFileSync(path.join(workspace, 'ghost2.txt'), 'x');
    const realStat = fs.statSync.bind(fs);
    vi.spyOn(fs, 'statSync').mockImplementation(((filePath: Parameters<typeof realStat>[0]) => {
      if (String(filePath).endsWith('ghost2.txt')) throw new Error('vanished');
      return realStat(filePath);
    }) as typeof fs.statSync);
    const tree = buildWorkspaceTree(workspace, { maxDepth: 1 });
    const ghost = tree.children?.find((child) => child.name === 'ghost2.txt');
    expect(ghost?.size).toBeNull();
  });
});

describe('resolveWorkspacesRoot deployment defaults', () => {
  const KEYS = ['VERCEL', 'VERCEL_ENV', 'HARNESS_WORKSPACES', 'TMPDIR'] as const;

  function withEnv(
    overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>,
    fn: () => void,
  ): void {
    const saved = KEYS.map((key) => ({
      key,
      value: process.env[key],
      present: key in process.env,
    }));
    try {
      for (const key of KEYS) {
        const next = overrides[key];
        if (next === undefined) delete process.env[key];
        else process.env[key] = next;
      }
      fn();
    } finally {
      for (const { key, value, present } of saved) {
        if (present) process.env[key] = value;
        else delete process.env[key];
      }
    }
  }

  it('uses the tmpdir root under the Vercel predicate', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wsroot-'));
    try {
      withEnv(
        { VERCEL: '1', VERCEL_ENV: 'production', HARNESS_WORKSPACES: undefined, TMPDIR: tmpRoot },
        () => {
          expect(resolveWorkspacesRoot()).toBe(path.join(tmpRoot, 'forge-workspaces'));
        },
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prefers an explicit HARNESS_WORKSPACES over the Vercel default', () => {
    withEnv(
      {
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        HARNESS_WORKSPACES: '/explicit/workspaces',
        TMPDIR: undefined,
      },
      () => {
        expect(resolveWorkspacesRoot()).toBe('/explicit/workspaces');
      },
    );
  });

  it('keeps the cwd default locally and under vercel dev', () => {
    withEnv(
      {
        VERCEL: undefined,
        VERCEL_ENV: undefined,
        HARNESS_WORKSPACES: undefined,
        TMPDIR: undefined,
      },
      () => {
        expect(resolveWorkspacesRoot()).toBe(path.join(process.cwd(), 'workspaces'));
      },
    );
    withEnv(
      { VERCEL: '1', VERCEL_ENV: 'development', HARNESS_WORKSPACES: undefined, TMPDIR: undefined },
      () => {
        expect(resolveWorkspacesRoot()).toBe(path.join(process.cwd(), 'workspaces'));
      },
    );
  });
});

describe('ancestor walk and entry ordering', () => {
  it('stops the ancestor walk at the filesystem root', () => {
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    try {
      expect(() => resolveInsideWorkspace(workspace, 'missing/deep.txt')).toThrow(/symlink/);
    } finally {
      existsSpy.mockRestore();
    }
  });

  it('sorts directories before files', () => {
    fs.mkdirSync(path.join(workspace, 'zdir'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'x');
    const entries = listWorkspaceEntries(workspace);
    expect(entries.map((entry) => entry.name)).toEqual(['zdir', 'a.txt']);
    expect(entries[0]!.type).toBe('directory');
  });
});

describe('buildWorkspaceTree depth zero', () => {
  it('returns a bare root when the depth budget is exhausted immediately', () => {
    fs.writeFileSync(path.join(workspace, 'top.txt'), 't');
    const tree = buildWorkspaceTree(workspace, { maxDepth: 0 });
    expect(tree.name).toBe('workspace');
    expect(tree.children ?? []).toEqual([]);
  });
});

describe('workspace file preview (opened-descriptor containment)', () => {
  function previewRequest(sessionId: string, filePath: string): Request {
    const params = new URLSearchParams({ sessionId, path: filePath });
    return new Request(`http://localhost:3000/api/workspace/file?${params}`);
  }

  it('previews a regular workspace file with its opened size', async () => {
    const session = getStore().createSession();
    const dir = getWorkspacePath(session.id);
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'preview body');
    const response = await getWorkspaceFile(previewRequest(session.id, 'hello.txt'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { content: string; size: number };
    expect(body.content).toBe('preview body');
    expect(body.size).toBe('preview body'.length);
  });

  it('refuses a symlink that resolves outside the workspace', async () => {
    const session = getStore().createSession();
    const dir = getWorkspacePath(session.id);
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'outside secret');
    fs.symlinkSync(outside, path.join(dir, 'escape.txt'));
    const response = await getWorkspaceFile(previewRequest(session.id, 'escape.txt'));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('resolves outside the session workspace'),
    });
  });

  it('allows a symlink that resolves inside the workspace', async () => {
    const session = getStore().createSession();
    const dir = getWorkspacePath(session.id);
    fs.writeFileSync(path.join(dir, 'real.txt'), 'inside body');
    fs.symlinkSync(path.join(dir, 'real.txt'), path.join(dir, 'alias.txt'));
    const response = await getWorkspaceFile(previewRequest(session.id, 'alias.txt'));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ content: 'inside body' });
  });

  it('loops over short reads until the preview cap or EOF', async () => {
    const session = getStore().createSession();
    const dir = getWorkspacePath(session.id);
    const body = 'x'.repeat(50_000);
    fs.writeFileSync(path.join(dir, 'big.txt'), body);
    const original = fs.readSync as unknown as (
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      pos: number,
    ) => number;
    const spy = vi
      .spyOn(fs, 'readSync')
      .mockImplementation(((
        fd: number,
        buffer: Buffer,
        offset: number,
        length: number,
        pos: number,
      ) => original(fd, buffer, offset, Math.min(length, 777), pos)) as typeof fs.readSync);
    try {
      const response = await getWorkspaceFile(previewRequest(session.id, 'big.txt'));
      expect(response.status).toBe(200);
      const payload = (await response.json()) as { content: string; size: number };
      expect(payload.content).toBe(body);
      expect(payload.size).toBe(body.length);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a fifo instead of blocking on open', async () => {
    const session = getStore().createSession();
    const dir = getWorkspacePath(session.id);
    execFileSync('mkfifo', [path.join(dir, 'pipe')]);
    const response = await getWorkspaceFile(previewRequest(session.id, 'pipe'));
    expect(response.status).toBe(400);
  });
});

describe('session workspace ownership helpers', () => {
  it('derives canonical scratch origins and refuses unbound project snapshots', () => {
    const managed = canonicalPathKey(managedWorkspacePath('session-x'));
    expect(
      snapshotBoundWorkspace('/bound/path', { id: 'session-x', workspaceKind: 'project' }),
    ).toBe('/bound/path');
    expect(
      snapshotBoundWorkspace(null, { id: 'session-x', projectId: 'p1', workspaceKind: 'project' }),
    ).toBeNull();
    expect(
      snapshotBoundWorkspace(null, { id: 'session-x', projectId: null, workspaceKind: 'project' }),
    ).toBeNull();
    expect(snapshotBoundWorkspace(null, { id: 'session-x', workspaceKind: 'scratch' })).toBe(
      managed,
    );
    expect(
      snapshotBoundWorkspace(null, {
        id: 'session-x',
        workspaceKind: 'scratch',
        workspacePath: managedWorkspacePath('session-x'),
      }),
    ).toBe(managed);
    const other = ensureWorkspace(path.join(root, 'elsewhere'));
    expect(
      snapshotBoundWorkspace(null, {
        id: 'session-x',
        workspaceKind: 'scratch',
        workspacePath: other,
      }),
    ).toBe(canonicalPathKey(other));
  });

  it('scopes managed-folder deletion to scratch-owned sessions', () => {
    const managed = managedWorkspacePath('session-x');
    expect(isDeletableScratchWorkspace({ workspaceKind: 'scratch' }, managed)).toBe(true);
    expect(
      isDeletableScratchWorkspace({ workspaceKind: 'scratch', workspacePath: managed }, managed),
    ).toBe(true);
    expect(
      isDeletableScratchWorkspace(
        { workspaceKind: 'scratch', workspacePath: path.join(root, 'elsewhere') },
        managed,
      ),
    ).toBe(false);
    expect(isDeletableScratchWorkspace({ workspaceKind: 'project' }, managed)).toBe(false);
    expect(
      isDeletableScratchWorkspace({ workspaceKind: 'scratch', projectId: 'p1' }, managed),
    ).toBe(false);
  });
});
