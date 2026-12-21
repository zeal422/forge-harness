import type { PermissionMode } from '@/lib/types';
import {
  desiredMode,
  getEntry,
  presentMode,
  type ModeEntry,
  type ModeState,
} from './session-mode-state';

interface ModeSnapshot {
  id: string;
  permissionMode: PermissionMode;
  updatedAt: string;
}

/**
 * Commits the list-reconciled mode for the active session onto its
 * detail copy. Detail-then-list reconciliation can let a newer list
 * response win the shared mode state, and the detail must then show
 * that same mode instead of the older detail response mode. Every
 * other detail field stays exactly as displayed.
 */
export function withActiveListMode<T extends ModeSnapshot>(
  detail: T,
  list: readonly ModeSnapshot[],
): T {
  const active = list.find((item) => item.id === detail.id);
  return active && active.permissionMode !== detail.permissionMode
    ? { ...detail, permissionMode: active.permissionMode }
    : detail;
}

function recordObserved(entry: ModeEntry, server: ModeSnapshot): void {
  if (!entry.observedModeUpdatedAt || server.updatedAt > entry.observedModeUpdatedAt) {
    entry.observedMode = server.permissionMode;
    entry.observedModeUpdatedAt = server.updatedAt;
  }
}

export interface ReconcileDetailResult<T> {
  session: T;
  applied: boolean;
  presentedMode: PermissionMode;
}

/**
 * Detail reconciliation: mode seeding is guarded by version, queue,
 * baseline, and current-detail freshness; non-mode fields come from the
 * fresher of server/current with that source's own timestamp.
 */
export function reconcileServerSession<T extends ModeSnapshot>(
  state: ModeState,
  sessionId: string,
  serverSession: T,
  capturedVersion: number,
  currentSession: T | null,
): ReconcileDetailResult<T> {
  const entry = getEntry(state, sessionId);
  const contentFresh = !currentSession || serverSession.updatedAt >= currentSession.updatedAt;
  const modeGuard =
    capturedVersion === entry.version &&
    !entry.inFlight &&
    !entry.pending &&
    (!entry.updatedAt || serverSession.updatedAt >= entry.updatedAt) &&
    // A response older than a retained observation must not seed over it
    // (equal-or-newer responses may seed and clear the observation below).
    (!entry.observedModeUpdatedAt || serverSession.updatedAt >= entry.observedModeUpdatedAt) &&
    (!currentSession || serverSession.updatedAt >= currentSession.updatedAt);
  let presented: PermissionMode;
  if (modeGuard) {
    entry.confirmedMode = serverSession.permissionMode;
    entry.updatedAt = serverSession.updatedAt;
    entry.observedMode = undefined;
    entry.observedModeUpdatedAt = undefined;
    entry.overlay = undefined;
    presented = presentMode(state, serverSession.permissionMode);
  } else {
    if (contentFresh) recordObserved(entry, serverSession);
    const current =
      desiredMode(entry) ?? currentSession?.permissionMode ?? serverSession.permissionMode;
    presented = presentMode(state, current);
  }
  const base = contentFresh || !currentSession ? serverSession : currentSession;
  return {
    session: { ...base, permissionMode: presented },
    applied: modeGuard,
    presentedMode: presented,
  };
}

/**
 * List reconciliation: per-entry guards like detail, summary-field
 * freshness against current summaries (and the active detail), retained
 * entries only for sessions created after the fetch began, newest-first.
 */
export function reconcileServerSessions<T extends ModeSnapshot>(
  state: ModeState,
  serverSessions: T[],
  capturedVersions: ReadonlyMap<string, number>,
  currentSessions: T[],
  activeSessionId: string | null,
  currentDetail: T | null,
  initialIds: ReadonlySet<string>,
): T[] {
  const currentById = new Map(currentSessions.map((item) => [item.id, item] as const));
  const serverIds = new Set<string>();
  const reconciled: T[] = [];
  for (const server of serverSessions) {
    const id = server.id;
    serverIds.add(id);
    const entry = getEntry(state, id);
    const current = currentById.get(id) ?? null;
    const activeDetail = id === activeSessionId ? currentDetail : null;
    const freshAgainst = (ts: string | undefined) => ts === undefined || server.updatedAt >= ts;
    const contentFresh = freshAgainst(current?.updatedAt) && freshAgainst(activeDetail?.updatedAt);
    const captured = capturedVersions.get(id) ?? 0;
    const modeGuard =
      captured === entry.version &&
      !entry.inFlight &&
      !entry.pending &&
      (!entry.updatedAt || server.updatedAt >= entry.updatedAt) &&
      (!entry.observedModeUpdatedAt || server.updatedAt >= entry.observedModeUpdatedAt) &&
      freshAgainst(current?.updatedAt) &&
      freshAgainst(activeDetail?.updatedAt);
    let presented: PermissionMode;
    if (modeGuard) {
      entry.confirmedMode = server.permissionMode;
      entry.updatedAt = server.updatedAt;
      entry.observedMode = undefined;
      entry.observedModeUpdatedAt = undefined;
      entry.overlay = undefined;
      presented = presentMode(state, server.permissionMode);
    } else {
      if (contentFresh) recordObserved(entry, server);
      const fallback = desiredMode(entry) ?? current?.permissionMode ?? server.permissionMode;
      presented = presentMode(state, fallback);
    }
    const fallbackBase =
      current === null
        ? activeDetail
        : activeDetail !== null && activeDetail.updatedAt > current.updatedAt
          ? activeDetail
          : current;
    const base = contentFresh ? server : (fallbackBase ?? server);
    reconciled.push({ ...base, permissionMode: presented });
  }
  for (const current of currentSessions) {
    const id = current.id;
    if (serverIds.has(id) || initialIds.has(id)) continue;
    const entry = getEntry(state, id);
    const fallback = desiredMode(entry) ?? current.permissionMode;
    reconciled.push({ ...current, permissionMode: presentMode(state, fallback) });
  }
  return reconciled
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      if (a.item.updatedAt === b.item.updatedAt) return a.index - b.index;
      return a.item.updatedAt < b.item.updatedAt ? 1 : -1;
    })
    .map((wrapped) => wrapped.item);
}
