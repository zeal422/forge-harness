import type { DatabaseSync } from 'node:sqlite';

/** Pending PKCE flows older than this are pruned on boot, start and exchange. */
export const PENDING_OAUTH_TTL_MS = 10 * 60 * 1000;

export interface PendingOAuthFlowRecord {
  state: string;
  providerId: string;
  codeVerifier: string;
  redirectUri: string;
  createdAt: number;
}

interface PendingOAuthFlowRow {
  state: string;
  provider_id: string;
  code_verifier: string;
  redirect_uri: string;
  created_at: number;
}

function mapFlow(row: PendingOAuthFlowRow): PendingOAuthFlowRecord {
  return {
    state: row.state,
    providerId: row.provider_id,
    codeVerifier: row.code_verifier,
    redirectUri: row.redirect_uri,
    createdAt: row.created_at,
  };
}

export function setPendingOAuthFlow(db: DatabaseSync, flow: PendingOAuthFlowRecord): void {
  db.prepare(
    `INSERT INTO oauth_pending (state, provider_id, code_verifier, redirect_uri, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(state) DO UPDATE SET provider_id = excluded.provider_id,
       code_verifier = excluded.code_verifier, redirect_uri = excluded.redirect_uri,
       created_at = excluded.created_at`,
  ).run(flow.state, flow.providerId, flow.codeVerifier, flow.redirectUri, flow.createdAt);
}

export function getPendingOAuthFlow(
  db: DatabaseSync,
  state: string,
): PendingOAuthFlowRecord | null {
  const row = db.prepare('SELECT * FROM oauth_pending WHERE state = ?').get(state) as unknown as
    PendingOAuthFlowRow | undefined;
  return row ? mapFlow(row) : null;
}

export function deletePendingOAuthFlow(db: DatabaseSync, state: string): boolean {
  const result = db.prepare('DELETE FROM oauth_pending WHERE state = ?').run(state);
  return Number(result.changes) > 0;
}

export function prunePendingOAuthFlows(db: DatabaseSync, olderThanMs: number): number {
  const cutoff = Date.now() - olderThanMs;
  const result = db.prepare('DELETE FROM oauth_pending WHERE created_at < ?').run(cutoff);
  return Number(result.changes);
}

export function clearPendingOAuthFlows(db: DatabaseSync): void {
  db.prepare('DELETE FROM oauth_pending').run();
}
