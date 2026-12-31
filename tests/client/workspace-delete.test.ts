import { describe, expect, it } from 'vitest';
import {
  sessionDeleteCopy,
  isSessionWorkspaceProtected,
  sessionDeleteFailureMessage,
} from '@/lib/client/workspace-delete';
import { EMPTY_STATS, type ProjectRecord, type SessionSummary } from '@/lib/types';

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'scratch-1',
    title: 't',
    status: 'idle',
    model: 'm',
    providerId: 'zai',
    permissionMode: 'default',
    projectId: null,
    workspacePath: null,
    workspaceKind: 'scratch',
    createdAt: '',
    updatedAt: '',
    messageCount: 0,
    stats: EMPTY_STATS,
    ...overrides,
  };
}

function project(id: string, path: string): ProjectRecord {
  return {
    id,
    name: id,
    path,
    pinned: false,
    archived: false,
    sessionCount: 1,
    createdAt: '',
    updatedAt: '',
  };
}

const ROOT = '/tmp/forge-workspaces';

describe('session workspace protection wording', () => {
  it('protects a detached project session even though projectId is null', () => {
    const detached = session({
      workspaceKind: 'project',
      projectId: null,
      workspacePath: '/tmp/project-a',
    });
    expect(isSessionWorkspaceProtected(detached, [detached], [], ROOT)).toBe(true);
    expect(sessionDeleteCopy('Detached', true)).toEqual({
      title: 'Delete session "Detached"?',
      description:
        'This cannot be undone. The session will be permanently deleted, but its folder and files stay on disk.',
    });
  });

  it('protects a scratch session referenced by a nested project folder', () => {
    const scratch = session();
    const nested = project('p1', `${ROOT}/scratch-1/project`);
    expect(isSessionWorkspaceProtected(scratch, [scratch], [nested], ROOT)).toBe(true);
  });

  it('protects a scratch session referenced by another session snapshot', () => {
    const scratch = session();
    const holder = session({
      id: 'holder',
      workspaceKind: 'project',
      workspacePath: `${ROOT}/scratch-1/nested`,
    });
    expect(isSessionWorkspaceProtected(scratch, [scratch, holder], [], ROOT)).toBe(true);
  });

  it('does not protect an unreferenced scratch session or outside references', () => {
    const scratch = session();
    const sibling = session({
      id: 'sibling',
      workspaceKind: 'project',
      workspacePath: `${ROOT}/sibling`,
    });
    expect(isSessionWorkspaceProtected(scratch, [scratch, sibling], [], ROOT)).toBe(false);
    expect(isSessionWorkspaceProtected(scratch, [scratch], [project('parent', ROOT)], ROOT)).toBe(
      false,
    );
    expect(sessionDeleteCopy('Scratch', false)).toEqual({
      title: 'Delete session "Scratch"?',
      description:
        'This cannot be undone. The session and its workspace folder and files will be permanently deleted.',
    });
  });

  it('handles root, relative, backslash, and normalized path spellings', () => {
    const scratch = session();
    expect(
      isSessionWorkspaceProtected(scratch, [scratch], [project('p', '/scratch-1/project')], '/'),
    ).toBe(true);
    expect(isSessionWorkspaceProtected(scratch, [scratch], [], '/')).toBe(false);
    expect(
      isSessionWorkspaceProtected(
        scratch,
        [scratch],
        [project('p', '\\tmp\\forge-workspaces\\scratch-1\\sub')],
        ROOT,
      ),
    ).toBe(true);
    expect(
      isSessionWorkspaceProtected(
        scratch,
        [scratch],
        [project('p', `${ROOT}/scratch-1/../other`)],
        ROOT,
      ),
    ).toBe(false);
    expect(
      isSessionWorkspaceProtected(
        scratch,
        [scratch],
        [project('p', '../outside'), project('q', '../../elsewhere')],
        ROOT,
      ),
    ).toBe(false);
    expect(
      isSessionWorkspaceProtected(scratch, [scratch], [project('p', './scratch-1/sub')], ''),
    ).toBe(true);
    expect(
      isSessionWorkspaceProtected(
        scratch,
        [scratch],
        [project('p', `${ROOT}/scratch-1//sub/`)],
        ROOT,
      ),
    ).toBe(true);
  });

  it('protects exact equal project and session references and ignores root parent traversals', () => {
    const scratch = session();
    expect(
      isSessionWorkspaceProtected(scratch, [scratch], [project('p', `${ROOT}/scratch-1`)], ROOT),
    ).toBe(true);
    const holder = session({
      id: 'holder',
      workspaceKind: 'project',
      workspacePath: `${ROOT}/scratch-1`,
    });
    expect(isSessionWorkspaceProtected(scratch, [scratch, holder], [], ROOT)).toBe(true);
    expect(isSessionWorkspaceProtected(scratch, [scratch], [project('p', '/..')], '/')).toBe(false);
  });

  it('treats a filesystem-root managed folder as containing absolute references', () => {
    const rootScratch = session({ workspacePath: '/' });
    expect(
      isSessionWorkspaceProtected(rootScratch, [rootScratch], [project('p', '/anything')], ROOT),
    ).toBe(true);
  });
});

describe('session delete failure wording', () => {
  it('turns a run-stopping 409 into a retry instruction', () => {
    const error = Object.assign(new Error('The session run is still stopping.'), {
      status: 409,
      code: 'run-stopping',
    });
    expect(sessionDeleteFailureMessage(error)).toBe(
      'The session run is still stopping. Delete again in a moment to retry.',
    );
  });

  it('passes other errors through and falls back for non-errors', () => {
    expect(sessionDeleteFailureMessage(new Error('boom'))).toBe('boom');
    expect(sessionDeleteFailureMessage('nope')).toBe('Failed to delete session.');
    expect(sessionDeleteFailureMessage({ code: 'other' })).toBe('Failed to delete session.');
  });
});
