import { describe, expect, it } from 'vitest';
import {
  ALL_PROJECTS_FILTER,
  SCRATCH_FILTER,
  lazyCreateProjectId,
  projectFieldsChanged,
  reconcileProjectFilter,
  shouldRestoreLastProject,
} from '@/lib/client/settings-projects-state';
import type { ProjectRecord } from '@/lib/types';

function project(id: string, archived = false): ProjectRecord {
  return {
    id,
    name: id,
    path: `/tmp/${id}`,
    pinned: false,
    archived,
    sessionCount: 1,
    createdAt: '',
    updatedAt: '',
  };
}

describe('reconcileProjectFilter', () => {
  it('resets an archived or unregistered project filter to all projects', () => {
    expect(reconcileProjectFilter('alpha', [project('alpha', true)])).toBe(ALL_PROJECTS_FILTER);
    expect(reconcileProjectFilter('alpha', [project('beta')])).toBe(ALL_PROJECTS_FILTER);
    expect(reconcileProjectFilter('alpha', [])).toBe(ALL_PROJECTS_FILTER);
  });

  it('keeps active projects and synthetic filters intact', () => {
    expect(reconcileProjectFilter('alpha', [project('alpha')])).toBe('alpha');
    expect(reconcileProjectFilter(ALL_PROJECTS_FILTER, [])).toBe(ALL_PROJECTS_FILTER);
    expect(reconcileProjectFilter(SCRATCH_FILTER, [])).toBe(SCRATCH_FILTER);
  });

  it('restores a server last project only when no choice intervened', () => {
    expect(shouldRestoreLastProject({ choiceAtStart: 0, choiceNow: 0, localValue: null })).toBe(
      true,
    );
    expect(shouldRestoreLastProject({ choiceAtStart: 0, choiceNow: 1, localValue: null })).toBe(
      false,
    );
    expect(shouldRestoreLastProject({ choiceAtStart: 0, choiceNow: 0, localValue: 'beta' })).toBe(
      false,
    );
  });

  it('detects project field changes against the latest detail after a switch', () => {
    const latestB = { id: 'b', projectId: 'pb', workspacePath: '/tmp/b' };
    expect(
      projectFieldsChanged(latestB, { id: 'b', projectId: 'pb', workspacePath: '/tmp/b2' }),
    ).toBe(true);
    expect(
      projectFieldsChanged(latestB, { id: 'b', projectId: 'pb', workspacePath: '/tmp/b' }),
    ).toBe(false);
    expect(
      projectFieldsChanged(latestB, { id: 'a', projectId: 'pa', workspacePath: '/tmp/a2' }),
    ).toBe(false);
    expect(projectFieldsChanged(null, latestB)).toBe(false);
    expect(projectFieldsChanged({ id: 'b', projectId: null, workspacePath: null }, latestB)).toBe(
      true,
    );
  });
});

describe('lazyCreateProjectId', () => {
  const projects = [project('alpha'), project('beta'), project('old', true)];

  it('binds an explicitly filtered active project', () => {
    expect(lazyCreateProjectId({ projects, filter: 'beta', lastProjectId: 'alpha' })).toBe('beta');
  });

  it('stays scratch for the scratch filter, no projects, or a stale filter', () => {
    expect(
      lazyCreateProjectId({ projects, filter: SCRATCH_FILTER, lastProjectId: 'alpha' }),
    ).toBeNull();
    expect(
      lazyCreateProjectId({ projects: [], filter: 'alpha', lastProjectId: 'alpha' }),
    ).toBeNull();
    expect(lazyCreateProjectId({ projects, filter: 'gone', lastProjectId: 'alpha' })).toBeNull();
    expect(lazyCreateProjectId({ projects, filter: 'old', lastProjectId: null })).toBeNull();
  });

  it('falls back to the last used active project under the all filter', () => {
    expect(
      lazyCreateProjectId({ projects, filter: ALL_PROJECTS_FILTER, lastProjectId: 'alpha' }),
    ).toBe('alpha');
    expect(
      lazyCreateProjectId({ projects, filter: ALL_PROJECTS_FILTER, lastProjectId: 'old' }),
    ).toBeNull();
    expect(
      lazyCreateProjectId({ projects, filter: ALL_PROJECTS_FILTER, lastProjectId: null }),
    ).toBeNull();
  });
});
