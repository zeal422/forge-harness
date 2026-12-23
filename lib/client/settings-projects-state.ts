import type { ProjectRecord, SessionSummary } from '../types';

export const ALL_PROJECTS_FILTER = 'all';
export const SCRATCH_FILTER = 'scratch';

/**
 * A server-restored last-project value applies only when local storage was
 * empty at request start and the user made no choice while it was pending.
 * Storage access can throw, so the choice revision is tracked in memory
 * instead of re-reading localStorage as the guard.
 */
export function shouldRestoreLastProject(options: {
  choiceAtStart: number;
  choiceNow: number;
  localValue: string | null;
}): boolean {
  return options.choiceAtStart === options.choiceNow && options.localValue === null;
}

/**
 * True when a committed summary changes the project fields of the detail
 * currently on screen. Computed against the latest detail (via ref), not a
 * render-time closure, so a switch during the refresh still bumps the
 * workspace version for whichever session ended up active.
 */
export function projectFieldsChanged(
  latestDetail: Pick<SessionSummary, 'id' | 'projectId' | 'workspacePath'> | null,
  summary: Pick<SessionSummary, 'id' | 'projectId' | 'workspacePath'>,
): boolean {
  if (!latestDetail || latestDetail.id !== summary.id) return false;
  // Both shapes come from the same session mapper, so projectId and
  // workspacePath are always present (string or null) on both sides.
  return (
    latestDetail.projectId !== summary.projectId ||
    latestDetail.workspacePath !== summary.workspacePath
  );
}

/**
 * Keeps the sidebar project filter valid when its project is archived or
 * unregistered: a selected project that is gone (or archived) falls back to
 * All projects so detached sessions stay visible and New session no longer
 * treats the stale filter id as a scratch request. Synthetic filters pass
 * through unchanged.
 */
export function reconcileProjectFilter(filter: string, projects: readonly ProjectRecord[]): string {
  if (filter === ALL_PROJECTS_FILTER || filter === SCRATCH_FILTER) return filter;
  return projects.some((project) => project.id === filter && !project.archived)
    ? filter
    : ALL_PROJECTS_FILTER;
}

/**
 * Project for a first-message lazy create with no active session, following
 * the New session picker rules without opening the picker mid-send: an
 * explicitly filtered active project wins, scratch or no projects stay
 * scratch, and the All-projects filter falls back to the last used active
 * project (or scratch when none is remembered).
 */
export function lazyCreateProjectId(options: {
  projects: readonly ProjectRecord[];
  filter: string;
  lastProjectId: string | null;
}): string | null {
  const active = options.projects.filter((project) => !project.archived);
  if (active.length === 0 || options.filter === SCRATCH_FILTER) return null;
  if (options.filter !== ALL_PROJECTS_FILTER) {
    return active.some((project) => project.id === options.filter) ? options.filter : null;
  }
  return options.lastProjectId && active.some((project) => project.id === options.lastProjectId)
    ? options.lastProjectId
    : null;
}
