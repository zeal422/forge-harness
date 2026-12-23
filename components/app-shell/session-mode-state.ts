import type { PermissionMode } from '@/lib/types';

/**
 * Pure per-session permission-mode state machine (no React, no fetch).
 * Entries carry a version token, the raw confirmed server mode plus its
 * ordering baseline timestamp (never the displayed snapshot timestamp),
 * an observed raw mode retained while guards block seeding, at most one
 * in-flight PATCH plus one collapsed pending selection, and an optimistic
 * run-start overlay. Transitions return display/effect descriptors for
 * the thin React wrapper to commit.
 */

export type ChangeModeResult =
  { ok: true; mode: PermissionMode } | { ok: false; mode: PermissionMode; error: string };

export interface ModePatchEffect {
  sessionId: string;
  /** Raw requested mode to PATCH. */
  mode: PermissionMode;
  version: number;
}

interface QueueItem {
  mode: PermissionMode;
  version: number;
  resolvers: Array<(result: ChangeModeResult) => void>;
}

export interface ModeEntry {
  version: number;
  confirmedMode: PermissionMode | undefined;
  updatedAt: string | undefined;
  observedMode: PermissionMode | undefined;
  observedModeUpdatedAt: string | undefined;
  inFlight: QueueItem | undefined;
  pending: QueueItem | undefined;
  overlay: { mode: PermissionMode; version: number } | undefined;
  settleWaiters: Array<(mode: PermissionMode) => void>;
}

export interface ModeState {
  entries: Map<string, ModeEntry>;
  allowedModes: PermissionMode[] | null;
  noSessionMode: PermissionMode;
}

export function createModeState(defaultMode: PermissionMode = 'default'): ModeState {
  return { entries: new Map(), allowedModes: null, noSessionMode: defaultMode };
}

export function getEntry(state: ModeState, sessionId: string): ModeEntry {
  let entry = state.entries.get(sessionId);
  if (!entry) {
    entry = {
      version: 0,
      confirmedMode: undefined,
      updatedAt: undefined,
      observedMode: undefined,
      observedModeUpdatedAt: undefined,
      inFlight: undefined,
      pending: undefined,
      overlay: undefined,
      settleWaiters: [],
    };
    state.entries.set(sessionId, entry);
  }
  return entry;
}

/** Displayed value for a raw mode under the recorded allowed modes. */
export function presentMode(state: ModeState, mode: PermissionMode): PermissionMode {
  const allowed = state.allowedModes;
  return allowed && allowed.length > 0 && !allowed.includes(mode) ? allowed[0]! : mode;
}

/** Records allowed modes; the wrapper re-clamps visible state from this. */
export function clampToAllowedModes(state: ModeState, modes: PermissionMode[]): void {
  state.allowedModes = modes;
}

export function getModeVersion(state: ModeState, sessionId: string): number {
  return getEntry(state, sessionId).version;
}

export function snapshotModeVersions(state: ModeState): Map<string, number> {
  const snapshot = new Map<string, number>();
  for (const [id, entry] of state.entries) snapshot.set(id, entry.version);
  return snapshot;
}

export function desiredMode(entry: ModeEntry): PermissionMode | undefined {
  return entry.pending?.mode ?? entry.inFlight?.mode ?? entry.overlay?.mode ?? entry.confirmedMode;
}

function presentedConfirmed(
  state: ModeState,
  entry: ModeEntry,
  fallback: PermissionMode,
): PermissionMode {
  const raw = entry.confirmedMode ?? entry.observedMode ?? fallback;
  return presentMode(state, raw);
}

/**
 * Effective mode reported to a settling PATCH while another PATCH stays
 * queued: a newer retained observation wins over the stale confirmed
 * baseline, without promoting or clearing the observation.
 */
function queuedCarriedMode(
  state: ModeState,
  entry: ModeEntry,
  fallback: PermissionMode,
): PermissionMode {
  if (
    entry.observedMode &&
    entry.observedModeUpdatedAt &&
    (!entry.updatedAt || entry.observedModeUpdatedAt > entry.updatedAt)
  ) {
    return presentMode(state, entry.observedMode);
  }
  return presentedConfirmed(state, entry, fallback);
}

/** Promotes a newer observed raw mode once the queue is settled. */
function promoteObserved(state: ModeState, entry: ModeEntry): boolean {
  if (!entry.observedMode || !entry.observedModeUpdatedAt) return false;
  if (entry.inFlight || entry.pending || entry.overlay) return false;
  if (!entry.updatedAt || entry.observedModeUpdatedAt > entry.updatedAt) {
    entry.confirmedMode = entry.observedMode;
    entry.updatedAt = entry.observedModeUpdatedAt;
    entry.observedMode = undefined;
    entry.observedModeUpdatedAt = undefined;
    return true;
  }
  if (entry.updatedAt && entry.observedModeUpdatedAt <= entry.updatedAt) {
    entry.observedMode = undefined;
    entry.observedModeUpdatedAt = undefined;
  }
  return false;
}

function drainSettleWaiters(
  state: ModeState,
  entry: ModeEntry,
  fallback: PermissionMode,
): PermissionMode {
  const presented = presentedConfirmed(state, entry, fallback);
  const waiters = entry.settleWaiters;
  entry.settleWaiters = [];
  for (const resolve of waiters) resolve(presented);
  return presented;
}

function dispatchPending(sessionId: string, entry: ModeEntry): ModePatchEffect | undefined {
  if (!entry.pending) return undefined;
  const pending = entry.pending;
  entry.pending = undefined;
  entry.inFlight = pending;
  return { sessionId, mode: pending.mode, version: pending.version };
}

export interface ChangeModeTransition {
  promise: Promise<ChangeModeResult>;
  effect: ModePatchEffect | undefined;
  optimisticMode: PermissionMode;
  version: number;
}

export function changeMode(
  state: ModeState,
  sessionId: string,
  requestedMode: PermissionMode,
): ChangeModeTransition {
  const entry = getEntry(state, sessionId);
  entry.version += 1;
  const version = entry.version;
  let resolveFn!: (result: ChangeModeResult) => void;
  const promise = new Promise<ChangeModeResult>((resolve) => {
    resolveFn = resolve;
  });
  const item: QueueItem = { mode: requestedMode, version, resolvers: [resolveFn] };
  let effect: ModePatchEffect | undefined;
  if (!entry.inFlight) {
    entry.inFlight = item;
    effect = { sessionId, mode: requestedMode, version };
  } else if (entry.pending) {
    // Collapse into the pending slot: the superseded selection resolves
    // with the superseding item's settled result.
    entry.pending.resolvers.push(resolveFn);
    entry.pending.mode = requestedMode;
    entry.pending.version = version;
  } else {
    entry.pending = item;
  }
  return { promise, effect, optimisticMode: presentMode(state, requestedMode), version };
}

/**
 * Applies the saved app default to the no-session starting mode, clamped
 * to the allowed list. Per-session entries are never touched, so an active
 * session keeps its own mode.
 */
export function applyDefaultMode(state: ModeState, mode: PermissionMode): PermissionMode {
  state.noSessionMode = presentMode(state, mode);
  return state.noSessionMode;
}

/** No-session selection: clamp locally, never queue a PATCH. */
export function changeModeNoSession(
  state: ModeState,
  requestedMode: PermissionMode,
): { ok: true; mode: PermissionMode } {
  const effective = presentMode(state, requestedMode);
  state.noSessionMode = effective;
  return { ok: true, mode: effective };
}

export interface SettleTransition {
  promise: Promise<PermissionMode>;
  /** Set when promotion at settle time changes the displayed mode. */
  displayMode: PermissionMode | undefined;
}

export function settleMode(
  state: ModeState,
  sessionId: string,
  fallbackMode: PermissionMode,
): SettleTransition {
  const entry = getEntry(state, sessionId);
  if (!entry.inFlight && !entry.pending) {
    const promoted = promoteObserved(state, entry);
    const presented = presentedConfirmed(state, entry, fallbackMode);
    return {
      promise: Promise.resolve(presented),
      displayMode: promoted ? presented : undefined,
    };
  }
  let resolveFn!: (mode: PermissionMode) => void;
  const promise = new Promise<PermissionMode>((resolve) => {
    resolveFn = resolve;
  });
  entry.settleWaiters.push(resolveFn);
  return { promise, displayMode: undefined };
}

export interface PatchSuccessTransition {
  effect: ModePatchEffect | undefined;
  displayMode: PermissionMode | undefined;
}

export function onModePatchSuccess(
  state: ModeState,
  sessionId: string,
  version: number,
  serverMode: PermissionMode,
  serverUpdatedAt: string,
): PatchSuccessTransition {
  const entry = getEntry(state, sessionId);
  const item = entry.inFlight;
  if (!item || item.version !== version) {
    return { effect: undefined, displayMode: undefined };
  }
  const observedConflicts =
    entry.observedModeUpdatedAt !== undefined &&
    (entry.observedModeUpdatedAt > serverUpdatedAt ||
      (entry.observedModeUpdatedAt === serverUpdatedAt &&
        entry.observedMode !== serverMode &&
        entry.observedMode !== undefined));
  let advanced = false;
  if (!observedConflicts) {
    if (
      !entry.updatedAt ||
      serverUpdatedAt > entry.updatedAt ||
      (serverUpdatedAt === entry.updatedAt && entry.confirmedMode === serverMode)
    ) {
      entry.confirmedMode = serverMode;
      entry.updatedAt = serverUpdatedAt;
      advanced = true;
    }
  }
  entry.inFlight = undefined;
  // An overlay from an older run-start must not outrank this newer
  // confirmed mode in desiredMode; only a newer overlay survives.
  if (entry.overlay && entry.overlay.version <= version) entry.overlay = undefined;
  const effect = dispatchPending(sessionId, entry);
  let displayMode: PermissionMode | undefined;
  if (!effect) {
    const promoted = promoteObserved(state, entry);
    const presented = drainSettleWaiters(state, entry, serverMode);
    for (const resolve of item.resolvers) resolve({ ok: true, mode: presented });
    if (advanced || promoted) displayMode = presented;
    return { effect: undefined, displayMode };
  }
  const carried = queuedCarriedMode(state, entry, serverMode);
  for (const resolve of item.resolvers) {
    resolve({ ok: true, mode: carried });
  }
  return { effect, displayMode: undefined };
}

export interface PatchFailureTransition {
  effect: ModePatchEffect | undefined;
  displayMode: PermissionMode | undefined;
  /** Non-superseded failures restore the baseline and toast (wrapper). */
  error: string | undefined;
}

export function onModePatchFailure(
  state: ModeState,
  sessionId: string,
  version: number,
  error: string,
  fallbackMode: PermissionMode,
): PatchFailureTransition {
  const entry = getEntry(state, sessionId);
  const item = entry.inFlight;
  if (!item || item.version !== version) {
    return { effect: undefined, displayMode: undefined, error: undefined };
  }
  entry.inFlight = undefined;
  const superseded = entry.pending !== undefined;
  if (superseded) {
    const effect = dispatchPending(sessionId, entry);
    const mode = queuedCarriedMode(state, entry, fallbackMode);
    for (const resolve of item.resolvers) resolve({ ok: false, mode, error });
    return { effect, displayMode: undefined, error: undefined };
  }
  if (entry.overlay && entry.overlay.version <= version) entry.overlay = undefined;
  promoteObserved(state, entry);
  const presented = drainSettleWaiters(state, entry, fallbackMode);
  for (const resolve of item.resolvers) resolve({ ok: false, mode: presented, error });
  return { effect: undefined, displayMode: presented, error };
}

/** Records an optimistic run-start overlay; never advances the baseline. */
export function recordRunStart(
  state: ModeState,
  sessionId: string,
  effectiveMode: PermissionMode,
): number {
  const entry = getEntry(state, sessionId);
  entry.version += 1;
  entry.overlay = { mode: effectiveMode, version: entry.version };
  return entry.version;
}

export function revertRunStart(
  state: ModeState,
  sessionId: string,
  overlayVersion: number,
  fallbackMode: PermissionMode,
): PermissionMode | undefined {
  const entry = getEntry(state, sessionId);
  if (entry.overlay?.version !== overlayVersion) return undefined;
  entry.overlay = undefined;
  if (entry.inFlight || entry.pending) return undefined;
  // The overlay blocked promotion while it stood; with it clear and the
  // queue settled, a retained newer observation becomes the baseline.
  promoteObserved(state, entry);
  return presentedConfirmed(state, entry, fallbackMode);
}

/** Seeds baseline/version from a server-created session. */
export function seedFromSession(
  state: ModeState,
  session: { id: string; permissionMode: PermissionMode; updatedAt: string },
): PermissionMode {
  const entry = getEntry(state, session.id);
  entry.version += 1;
  entry.confirmedMode = session.permissionMode;
  entry.updatedAt = session.updatedAt;
  entry.observedMode = undefined;
  entry.observedModeUpdatedAt = undefined;
  entry.overlay = undefined;
  return presentMode(state, session.permissionMode);
}
