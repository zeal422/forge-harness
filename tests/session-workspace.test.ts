import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceError, resolveSessionWorkspace } from '@/lib/workspace';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
import { EMPTY_STATS, type SessionSummary } from '@/lib/types';

function minimalSession(): SessionSummary {
  return {
    id: 'session-1',
    title: '',
    status: 'idle',
    model: '',
    providerId: 'zai',
    permissionMode: 'default',
    createdAt: '',
    updatedAt: '',
    messageCount: 0,
    stats: EMPTY_STATS,
  };
}

let dir: string;
let scratchRoot: string;
let projectFolder: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ws-resolve-')));
  scratchRoot = path.join(dir, 'workspaces');
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
  process.env.HARNESS_WORKSPACES = scratchRoot;
  projectFolder = path.join(dir, 'project');
  fs.mkdirSync(projectFolder, { recursive: true });
});

afterEach(() => {
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveSessionWorkspace', () => {
  it('creates and returns the managed scratch directory by default', () => {
    const resolved = resolveSessionWorkspace({ sessionId: 'session-1' });
    expect(resolved).toBe(path.join(scratchRoot, 'session-1'));
    expect(fs.statSync(resolved).isDirectory()).toBe(true);
  });

  it('prefers the live project folder over the stored snapshot', () => {
    const stale = path.join(dir, 'stale');
    const resolved = resolveSessionWorkspace({
      sessionId: 'session-1',
      projectId: 'project-1',
      workspacePath: stale,
      projectPath: projectFolder,
    });
    expect(resolved).toBe(projectFolder);
    expect(fs.existsSync(stale)).toBe(false);
  });

  it('uses the detached snapshot after a project is unregistered', () => {
    expect(
      resolveSessionWorkspace({
        sessionId: 'session-1',
        workspacePath: projectFolder,
      }),
    ).toBe(projectFolder);
  });

  it('recreates a managed snapshot through the scratch branch', () => {
    const managed = path.join(scratchRoot, 'session-2');
    const resolved = resolveSessionWorkspace({
      sessionId: 'session-2',
      workspacePath: managed,
    });
    expect(resolved).toBe(managed);
    expect(fs.statSync(resolved).isDirectory()).toBe(true);
  });

  it('refuses an attached session whose project folder is gone', () => {
    expect(() =>
      resolveSessionWorkspace({
        sessionId: 'session-1',
        projectId: 'project-1',
        projectPath: path.join(dir, 'deleted-folder'),
      }),
    ).toThrow(/does not exist/);
    expect(() =>
      resolveSessionWorkspace({ sessionId: 'session-1', projectId: 'project-1' }),
    ).toThrow(WorkspaceError);
  });

  it('refuses a symlinked project folder root', () => {
    const link = path.join(dir, 'linked-project');
    fs.symlinkSync(projectFolder, link, 'dir');
    expect(() => resolveSessionWorkspace({ sessionId: 'session-1', workspacePath: link })).toThrow(
      /not a real directory/,
    );
  });

  it('refuses a stored folder redirected through a replaced parent symlink', () => {
    const registered = path.join(dir, 'registered');
    const storedProject = path.join(registered, 'project');
    fs.mkdirSync(storedProject, { recursive: true });
    const stored = fs.realpathSync(storedProject);
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    // The parent moves away and a symlink takes its place. The final
    // component stays a real directory through the link, so only the
    // realpath-versus-stored comparison can catch the redirect.
    fs.renameSync(registered, path.join(outside, 'registered'));
    fs.symlinkSync(path.join(outside, 'registered'), registered, 'dir');

    expect(() =>
      resolveSessionWorkspace({ sessionId: 'session-1', workspacePath: stored }),
    ).toThrow(/parent symlink/);
    expect(() =>
      resolveSessionWorkspace({
        sessionId: 'session-1',
        projectId: 'project-1',
        projectPath: stored,
      }),
    ).toThrow(/parent symlink/);
    expect(() =>
      resolveSessionWorkspace({ sessionId: 'session-1', workspacePath: stored }),
    ).toThrow(WorkspaceError);
  });

  it('refuses a project-owned snapshot at the managed path instead of recreating it', () => {
    const managed = path.join(scratchRoot, 'session-9');
    expect(() =>
      resolveSessionWorkspace({
        sessionId: 'session-9',
        workspacePath: managed,
        workspaceKind: 'project',
      }),
    ).toThrow(/does not exist/);
    expect(fs.existsSync(managed)).toBe(false);
    expect(
      resolveSessionWorkspace({
        sessionId: 'session-9',
        workspacePath: managed,
        workspaceKind: 'scratch',
      }),
    ).toBe(managed);
    expect(fs.existsSync(managed)).toBe(true);
  });

  it('resolves through a store lookup for attached, detached, and missing projects', () => {
    const store = {
      getProject: (id: string) => (id === 'project-1' ? { path: projectFolder } : null),
    };
    expect(
      resolveWorkspaceForSession(store, {
        ...minimalSession(),
        projectId: 'project-1',
        workspacePath: path.join(dir, 'stale'),
      }),
    ).toBe(projectFolder);
    // The project row is gone but the snapshot remains: detached resolution.
    expect(
      resolveWorkspaceForSession(store, {
        ...minimalSession(),
        projectId: 'project-gone',
        workspacePath: projectFolder,
      }),
    ).toBe(projectFolder);
    // No project columns at all: managed scratch by session id.
    expect(resolveWorkspaceForSession(store, minimalSession())).toBe(
      path.join(scratchRoot, 'session-1'),
    );
  });

  it('rejects invalid session ids before joining paths', () => {
    expect(() => resolveSessionWorkspace({ sessionId: '../escape' })).toThrow(/Invalid session id/);
  });
});
