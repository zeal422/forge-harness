import type { SessionDetail } from '../types';
import { isVercelDeployment } from '../deploy-target';
import { getStore } from '../db';
import { getRunRegistry } from './run-registry';

// Matches the pinned 300s route maxDuration: no hosted run can outlive it,
// so persisted `running` untouched for longer is provably a killed run.
const STALE_RUN_MS = 300_000;
/** Same-millisecond logical timestamp bumps stay within this tolerance. */
const LOGICAL_SKEW_MS = 5_000;

/**
 * Blocks only credibly active runs (fresh `running` under the Vercel age
 * rule); otherwise reconciles the observed record to `error`. Locally that
 * clears persisted `running` with no local run: supported topology is one process.
 */
export function reconcileStaleSessionRun(session: SessionDetail): boolean {
  if (session.status !== 'running') return false;
  // A locally active run is credible by definition: never mark its
  // session failed from a read path (detail GETs during the run would
  // otherwise flip it mid-flight and clear its claim ownership).
  if (getRunRegistry().isRunning(session.id)) return true;
  const ageMs = Date.now() - Date.parse(session.updatedAt);
  if (isVercelDeployment() && ageMs <= STALE_RUN_MS && ageMs >= -LOGICAL_SKEW_MS) {
    return true;
  }
  const store = getStore();
  if (store.markSessionErrorIfUnchanged(session.id, session.updatedAt)) return false;
  const current = store.getSession(session.id);
  return current !== null && current.status === 'running';
}
