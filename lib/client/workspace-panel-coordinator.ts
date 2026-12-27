/**
 * Pure sequencing for the workspace panel's reads and trust mutations.
 *
 * Workspace reads (initial load and refresh) and trust toggles race each
 * other: a slow read landing after a toggle would overwrite the toggle's
 * fresh value with stale trust, and a response for a previous session
 * could render under the new one. Every read captures a token (session,
 * read sequence, trust revision); a trust mutation bumps the revision and
 * marks itself pending, which invalidates older reads and reads started
 * while the mutation is in flight. Settling the mutation bumps the
 * revision again so reads started during the POST can never apply their
 * trust over the settled value.
 */
export interface PanelCoordinator {
  sessionId: string | null;
  readSeq: number;
  trustRevision: number;
  mutationSeq: number;
  pendingMutationId: number;
  /** Workspace the pending mutation was started against, if known. */
  pendingMutationWorkspace: string | null;
}

export interface PanelReadToken {
  sessionId: string;
  readId: number;
  trustRevision: number;
}

export function createPanelCoordinator(): PanelCoordinator {
  return {
    sessionId: null,
    readSeq: 0,
    trustRevision: 0,
    mutationSeq: 0,
    pendingMutationId: 0,
    pendingMutationWorkspace: null,
  };
}

function resetForSession(state: PanelCoordinator, sessionId: string): void {
  state.sessionId = sessionId;
  // readSeq stays monotonic across sessions: resetting it would let a
  // token from an earlier visit to the same session (A, then B, then A
  // again) collide with that session's newest read id.
  state.pendingMutationId = 0;
  state.pendingMutationWorkspace = null;
  state.trustRevision += 1;
}

/** Starts a read for a session, resetting sequencing when the session changes. */
export function beginPanelRead(state: PanelCoordinator, sessionId: string): PanelReadToken {
  if (state.sessionId !== sessionId) resetForSession(state, sessionId);
  state.readSeq += 1;
  return { sessionId, readId: state.readSeq, trustRevision: state.trustRevision };
}

/** True when the token is still the latest read for its session. */
export function isLatestPanelRead(state: PanelCoordinator, token: PanelReadToken): boolean {
  return state.sessionId === token.sessionId && token.readId === state.readSeq;
}

/**
 * True when a read may apply its trust value: it is the latest read, no
 * trust mutation has begun or settled since it started (revision match),
 * and no mutation is pending. Tree and instruction updates use
 * isLatestPanelRead alone, so freshness of trust never blocks them.
 */
export function canApplyPanelTrust(state: PanelCoordinator, token: PanelReadToken): boolean {
  return (
    isLatestPanelRead(state, token) &&
    token.trustRevision === state.trustRevision &&
    state.pendingMutationId === 0
  );
}

/**
 * Marks a trust mutation pending for a session and returns its id. The
 * revision bump invalidates every read started before this moment. The
 * workspace the toggle displayed is recorded with the mutation so a
 * settle landing after the panel moved to another workspace can refuse
 * to apply the stale result (and revalidate instead).
 */
export function beginPanelTrustMutation(
  state: PanelCoordinator,
  sessionId: string,
  workspace?: string | null,
): number {
  if (state.sessionId !== sessionId) resetForSession(state, sessionId);
  state.mutationSeq += 1;
  state.pendingMutationId = state.mutationSeq;
  state.pendingMutationWorkspace = workspace ?? null;
  state.trustRevision += 1;
  return state.pendingMutationId;
}

/** The workspace recorded for the pending mutation, or null when none is pending or known. */
export function pendingPanelTrustWorkspace(state: PanelCoordinator): string | null {
  return state.pendingMutationId === 0 ? null : state.pendingMutationWorkspace;
}

/** True while a local trust mutation is pending and owns the trust value. */
export function hasPendingPanelTrustMutation(state: PanelCoordinator): boolean {
  return state.pendingMutationId !== 0;
}

/**
 * Invalidates trust application for reads already in flight without
 * marking a mutation pending. Used when a committed change arrives from
 * outside this panel (another session on the same workspace): those reads
 * carry older trust and must not overwrite the published value.
 */
export function invalidatePanelTrustReads(state: PanelCoordinator): void {
  state.trustRevision += 1;
}

/**
 * Settles the pending mutation when the id still matches this session's
 * pending mutation. The revision bump invalidates reads started while
 * the mutation was pending, preserving the settled trust value.
 */
export function settlePanelTrustMutation(
  state: PanelCoordinator,
  sessionId: string,
  mutationId: number,
): boolean {
  if (state.sessionId !== sessionId || state.pendingMutationId !== mutationId) return false;
  state.pendingMutationId = 0;
  state.pendingMutationWorkspace = null;
  state.trustRevision += 1;
  return true;
}
