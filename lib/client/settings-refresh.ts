import type { SessionSummary } from '../types';

/**
 * Monotonic sequence ownership for overlapping refreshes: only the newest
 * caller may commit, so a slower earlier response cannot overwrite fresher
 * state. Each request captures `next()` and commits only when `isCurrent`
 * still holds for its sequence.
 */
export interface RefreshSequence {
  next: () => number;
  isCurrent: (sequence: number) => boolean;
}

export function createRefreshSequence(): RefreshSequence {
  let current = 0;
  return {
    next: () => {
      current += 1;
      return current;
    },
    isCurrent: (sequence) => sequence === current,
  };
}

/**
 * Refreshes the session summary list after a project mutation while
 * preserving mode versions captured before the request starts. Session ids
 * are also snapshotted before the fetch so a session created while the GET
 * is in flight is retained, and tombstones filter deleted sessions that a
 * stale server response could otherwise resurrect.
 */
export async function refreshReconciledSessions(options: {
  snapshotModeVersions: () => Map<string, number>;
  snapshotSessionIds: () => Set<string>;
  fetchSessions: () => Promise<{ sessions: SessionSummary[] }>;
  reconcileServerSessions: (
    sessions: SessionSummary[],
    capturedVersions: ReadonlyMap<string, number>,
    reconcileOptions?: { initialIds?: ReadonlySet<string> },
  ) => SessionSummary[];
  getDeletedIds?: () => ReadonlySet<string>;
  /**
   * Request ownership, checked after the fetch and before reconcile: a
   * stale response must neither reconcile (which mutates shared mode
   * state) nor be committed by the caller.
   */
  isCurrent?: () => boolean;
}): Promise<SessionSummary[]> {
  const capturedVersions = options.snapshotModeVersions();
  const initialIds = options.snapshotSessionIds();
  const result = await options.fetchSessions();
  if (options.isCurrent && !options.isCurrent()) return [];
  const reconciled = options.reconcileServerSessions(result.sessions, capturedVersions, {
    initialIds,
  });
  const deletedIds = options.getDeletedIds?.();
  if (!deletedIds || deletedIds.size === 0) return reconciled;
  return reconciled.filter((item) => !deletedIds.has(item.id));
}
