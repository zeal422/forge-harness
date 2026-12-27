import { apiFetch } from './api';

export type WorkspaceTrustFetcher = <T>(path: string, init?: RequestInit) => Promise<T>;

/** Persists one workspace trust decision for a session and returns the stored value. */
export async function postWorkspaceTrust(
  sessionId: string,
  trusted: boolean,
  workspace: string,
  fetcher: WorkspaceTrustFetcher = apiFetch,
): Promise<boolean> {
  const result = await fetcher<{ trusted: boolean }>('/api/workspace/trust', {
    method: 'POST',
    body: JSON.stringify({ sessionId, trusted, workspace }),
  });
  return result.trusted;
}

/** Reads the authoritative trust decision and current workspace for a session. */
export async function getWorkspaceTrust(
  sessionId: string,
  fetcher: WorkspaceTrustFetcher = apiFetch,
): Promise<{ trusted: boolean; workspace: string }> {
  return fetcher<{ trusted: boolean; workspace: string }>(
    `/api/workspace/trust?sessionId=${encodeURIComponent(sessionId)}`,
  );
}

export interface WorkspaceTrustChange {
  sessionId: string;
  workspace: string;
  /** Confirmed value, or null when the outcome is unknown and panels must revalidate. */
  trusted: boolean | null;
  /** Monotonic publish sequence; higher is newer. */
  epoch: number;
}

/**
 * Shared in-page trust sync. Sessions on the same workspace mount separate
 * panels with session-local state, so a commit made through one session's
 * toggle must reach the others without a reload. The latest committed
 * value per workspace is recorded with a monotonic epoch and broadcast to
 * subscribers; panels reconcile reads and live updates against it.
 */
let syncEpoch = 0;
const latestByWorkspace = new Map<string, WorkspaceTrustChange>();
const listeners = new Set<(change: WorkspaceTrustChange) => void>();

export function publishWorkspaceTrustChange(
  sessionId: string,
  workspace: string,
  trusted: boolean | null,
): WorkspaceTrustChange {
  const change: WorkspaceTrustChange = { sessionId, workspace, trusted, epoch: ++syncEpoch };
  latestByWorkspace.set(workspace, change);
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch {
      // A broken listener must not stop the publish reaching the rest.
    }
  }
  return change;
}

export function subscribeWorkspaceTrustChanges(
  listener: (change: WorkspaceTrustChange) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function latestWorkspaceTrustChange(workspace: string): WorkspaceTrustChange | null {
  return latestByWorkspace.get(workspace) ?? null;
}

export function workspaceTrustSyncEpoch(): number {
  return syncEpoch;
}

const mutationLocks = new Map<string, Promise<void>>();

/**
 * Serializes trust mutations per workspace. Two toggles on the same
 * workspace (in this or another session) can commit server-side in one
 * order and resolve in another; running each whole toggle lifecycle
 * (POST, recovery read, publish, settle) inside this lock keeps local
 * publication order identical to server commit order per workspace.
 * Different workspaces stay independent, a failed task still releases
 * the lock for the next one, and idle lock entries are dropped.
 */
export function withWorkspaceTrustMutationLock<T>(
  workspace: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = mutationLocks.get(workspace) ?? Promise.resolve();
  const run = previous.then(() => task());
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined,
  );
  mutationLocks.set(workspace, tail);
  void tail.then(() => {
    if (mutationLocks.get(workspace) === tail) mutationLocks.delete(workspace);
  });
  return run;
}
