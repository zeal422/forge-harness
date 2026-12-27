'use client';

import { useEffect, useRef, useState } from 'react';
import {
  getWorkspaceTrust,
  postWorkspaceTrust,
  publishWorkspaceTrustChange,
  withWorkspaceTrustMutationLock,
} from '@/lib/client/workspace-trust';
import { cx } from '@/lib/utils';

const TRUST_TITLE =
  'Workspace trust is captured when a run starts; changes apply to new runs. New or unseen folders start untrusted. Untrusted workspaces skip forge.json setup commands, MCP servers, and HTTP hooks, and forge.json, custom agent, and saved workspace-scope and session-scope allow rules stop applying.';

/**
 * Optimistic trust toggle for one session. `trusted: null` or a null
 * workspace means the current session's trust has not loaded yet: the
 * toggle stays disabled with a neutral label instead of showing another
 * session's value. The POST carries the displayed workspace so a folder
 * change since load answers 409 instead of toggling the wrong folder.
 * Authoritative outcomes are published to the shared trust sync even
 * when this toggle is no longer current (another session may share the
 * workspace), while settling into this panel stays guarded by request
 * id, owning session, and unmount. A rejected POST revalidates against
 * the server: it may have committed before the failure landed.
 */
export function WorkspaceTrustToggle({
  sessionId,
  trusted,
  workspace,
  onTrustStart,
  onTrustSettled,
}: {
  sessionId: string;
  /** Loaded trust for this session, or null while it has not loaded. */
  trusted: boolean | null;
  /** Workspace the displayed trust belongs to, or null while not loaded. */
  workspace: string | null;
  /** Begins a coordinated mutation; returns its mutation id. */
  onTrustStart: (sessionId: string, workspace: string | null, optimisticTrusted: boolean) => number;
  /** Settles a mutation with the confirmed value, the revalidated value, or null when unknown. */
  onTrustSettled: (sessionId: string, mutationId: number, trusted: boolean | null) => void;
}) {
  // Pending is tagged with its owning session, so a session switch hides
  // a still-running POST for the previous session. The render-time reset
  // also clears the tag on switch, so switching away and back while the
  // old POST is in flight never leaves the returned session stuck disabled.
  const [pendingFor, setPendingFor] = useState<string | null>(null);
  const [seenSessionId, setSeenSessionId] = useState(sessionId);
  if (seenSessionId !== sessionId) {
    setSeenSessionId(sessionId);
    setPendingFor(null);
  }
  const pendingRef = useRef(false);
  const requestRef = useRef(0);
  const sessionRef = useRef(sessionId);

  useEffect(() => {
    sessionRef.current = sessionId;
    requestRef.current += 1;
    pendingRef.current = false;
  }, [sessionId]);

  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    [],
  );

  const toggle = async () => {
    if (pendingRef.current || trusted === null || workspace === null) return;
    const startSession = sessionId;
    const displayedWorkspace = workspace;
    const next = !trusted;
    // A stale start (mutationId 0) must claim nothing: no pending state,
    // no lock, and no POST for a session this panel no longer owns.
    const mutationId = onTrustStart(startSession, displayedWorkspace, next);
    if (mutationId === 0) return;
    const requestId = ++requestRef.current;
    pendingRef.current = true;
    setPendingFor(startSession);
    try {
      // The whole lifecycle (POST, recovery read, publish, settle) runs
      // inside the per-workspace lock so concurrent toggles on one
      // workspace publish and settle in server commit order.
      await withWorkspaceTrustMutationLock(displayedWorkspace, async () => {
        try {
          const confirmed = await postWorkspaceTrust(startSession, next, displayedWorkspace);
          // The server committed this value: publish it for every panel on
          // this workspace even when this toggle has moved on.
          publishWorkspaceTrustChange(startSession, displayedWorkspace, confirmed);
          // Always settle this mutation: the hook owns session, workspace,
          // and mutation-id checks and ignores stale callbacks, while a
          // skipped settle would leave its pending state stuck.
          onTrustSettled(startSession, mutationId, confirmed);
        } catch {
          // The POST may have committed before the failure (network drop,
          // aborted response): re-read the authoritative value for the
          // displayed workspace instead of guessing a rollback.
          let revalidated: boolean | null = null;
          try {
            const current = await getWorkspaceTrust(startSession);
            if (current.workspace === displayedWorkspace) {
              revalidated = current.trusted;
              publishWorkspaceTrustChange(startSession, displayedWorkspace, current.trusted);
            }
          } catch {
            revalidated = null;
          }
          // Unknown outcome: broadcast it too, so sibling panels revalidate
          // instead of keeping a stale value. Publishing before settling
          // means this panel's own revalidation captures the new epoch.
          if (revalidated === null) {
            publishWorkspaceTrustChange(startSession, displayedWorkspace, null);
          }
          onTrustSettled(startSession, mutationId, revalidated);
        }
      });
    } finally {
      if (requestRef.current === requestId) {
        pendingRef.current = false;
        setPendingFor(null);
      }
    }
  };

  const loaded = trusted !== null && workspace !== null;
  const pending = pendingFor === sessionId;
  return (
    <button
      type="button"
      aria-pressed={loaded ? trusted : false}
      disabled={!loaded || pending}
      onClick={() => void toggle()}
      title={TRUST_TITLE}
      className={cx(
        'shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9px] tracking-widest uppercase transition-colors',
        !loaded
          ? 'border-line text-muted-2'
          : trusted
            ? 'border-lime/40 text-lime hover:bg-lime/10'
            : 'border-warn/50 text-warn hover:bg-warn/10',
        pending && 'opacity-50',
      )}
    >
      {!loaded ? 'Trust' : trusted ? 'Trusted' : 'Untrusted'}
    </button>
  );
}
