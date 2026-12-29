import type { DatabaseSync } from 'node:sqlite';

/** Pending flows older than this are pruned on boot, start and exchange. */
export const PENDING_OAUTH_TTL_MS = 10 * 60 * 1000;

export type PendingFlowKind = 'redirect' | 'device';

export interface PendingOAuthFlowRecord {
  state: string;
  providerId: string;
  /** PKCE verifier; null for device flows that never issue one. */
  codeVerifier: string | null;
  /** App callback URI; null for device flows. */
  redirectUri: string | null;
  createdAt: number;
  flowKind: PendingFlowKind;
  /** Server-derived app origin the flow was started from. */
  appOrigin: string | null;
  /** GitHub device code; server-held, never sent to the client. */
  deviceCode: string | null;
  intervalMs: number | null;
  /** Absolute expiry; null means the legacy created_at + TTL fallback. */
  expiresAt: number | null;
}

interface PendingOAuthFlowRow {
  state: string;
  provider_id: string;
  code_verifier: string | null;
  redirect_uri: string | null;
  created_at: number;
  flow_kind: string;
  app_origin: string | null;
  device_code: string | null;
  interval_ms: number | null;
  expires_at: number | null;
}

function mapFlow(row: PendingOAuthFlowRow): PendingOAuthFlowRecord {
  return {
    state: row.state,
    providerId: row.provider_id,
    codeVerifier: row.code_verifier,
    redirectUri: row.redirect_uri,
    createdAt: row.created_at,
    flowKind: row.flow_kind === 'device' ? 'device' : 'redirect',
    appOrigin: row.app_origin,
    deviceCode: row.device_code,
    intervalMs: row.interval_ms,
    expiresAt: row.expires_at,
  };
}

function effectiveExpiresAt(row: PendingOAuthFlowRow): number {
  return row.expires_at ?? row.created_at + PENDING_OAUTH_TTL_MS;
}

function isExpiredRow(row: PendingOAuthFlowRow, now = Date.now()): boolean {
  return effectiveExpiresAt(row) <= now;
}

export function setPendingOAuthFlow(db: DatabaseSync, flow: PendingOAuthFlowRecord): void {
  db.prepare(
    `INSERT INTO oauth_pending (state, provider_id, code_verifier, redirect_uri, created_at,
       flow_kind, app_origin, device_code, interval_ms, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(state) DO UPDATE SET provider_id = excluded.provider_id,
       code_verifier = excluded.code_verifier, redirect_uri = excluded.redirect_uri,
       created_at = excluded.created_at, flow_kind = excluded.flow_kind,
       app_origin = excluded.app_origin, device_code = excluded.device_code,
       interval_ms = excluded.interval_ms, expires_at = excluded.expires_at`,
  ).run(
    flow.state,
    flow.providerId,
    flow.codeVerifier,
    flow.redirectUri,
    flow.createdAt,
    flow.flowKind,
    flow.appOrigin,
    flow.deviceCode,
    flow.intervalMs,
    flow.expiresAt,
  );
}

export function getPendingOAuthFlow(
  db: DatabaseSync,
  state: string,
): PendingOAuthFlowRecord | null {
  const row = db.prepare('SELECT * FROM oauth_pending WHERE state = ?').get(state) as unknown as
    PendingOAuthFlowRow | undefined;
  if (!row) return null;
  // Expiry is enforced here so every lookup path (exchange, callback, poll)
  // rejects stale flows identically; expired rows are deleted on contact.
  if (isExpiredRow(row)) {
    db.prepare('DELETE FROM oauth_pending WHERE state = ?').run(state);
    return null;
  }
  return mapFlow(row);
}

/**
 * Atomically redeems a pending flow: one DELETE...RETURNING statement
 * removes and returns the row, so concurrent exchanges cannot both win.
 * Expired rows are deleted by the same statement and reported as absent.
 */
export function consumePendingOAuthFlow(
  db: DatabaseSync,
  state: string,
): PendingOAuthFlowRecord | null {
  const row = db
    .prepare('DELETE FROM oauth_pending WHERE state = ? RETURNING *')
    .get(state) as unknown as PendingOAuthFlowRow | undefined;
  if (!row || isExpiredRow(row)) return null;
  return mapFlow(row);
}

export function getPendingOAuthFlowByProviderOrigin(
  db: DatabaseSync,
  providerId: string,
  appOrigin: string,
): PendingOAuthFlowRecord | null {
  const rows = db
    .prepare(
      'SELECT * FROM oauth_pending WHERE provider_id = ? AND app_origin = ? ORDER BY created_at DESC',
    )
    .all(providerId, appOrigin) as unknown as PendingOAuthFlowRow[];
  for (const row of rows) {
    if (isExpiredRow(row)) {
      db.prepare('DELETE FROM oauth_pending WHERE state = ?').run(row.state);
      continue;
    }
    return mapFlow(row);
  }
  return null;
}

export function deletePendingOAuthFlow(db: DatabaseSync, state: string): boolean {
  const result = db.prepare('DELETE FROM oauth_pending WHERE state = ?').run(state);
  return Number(result.changes) > 0;
}

export function deletePendingOAuthFlowsForProvider(db: DatabaseSync, providerId: string): number {
  const result = db.prepare('DELETE FROM oauth_pending WHERE provider_id = ?').run(providerId);
  return Number(result.changes);
}

export function deletePendingOAuthFlowsForProviderOrigin(
  db: DatabaseSync,
  providerId: string,
  appOrigin: string,
): number {
  const result = db
    .prepare('DELETE FROM oauth_pending WHERE provider_id = ? AND app_origin = ?')
    .run(providerId, appOrigin);
  return Number(result.changes);
}

export function updatePendingOAuthFlowInterval(
  db: DatabaseSync,
  state: string,
  intervalMs: number,
): void {
  db.prepare('UPDATE oauth_pending SET interval_ms = ? WHERE state = ?').run(intervalMs, state);
}

export function prunePendingOAuthFlows(db: DatabaseSync, olderThanMs: number): number {
  const now = Date.now();
  // Absolute expiry governs rows that carry one (a 15-minute device flow
  // must survive the 10-minute sweep); the created-at cutoff applies only
  // to legacy rows without an expiry.
  const result = db
    .prepare(
      `DELETE FROM oauth_pending WHERE (expires_at IS NOT NULL AND expires_at <= ?)
         OR (expires_at IS NULL AND created_at <= ?)`,
    )
    .run(now, now - olderThanMs);
  return Number(result.changes);
}

export function clearPendingOAuthFlows(db: DatabaseSync): void {
  db.prepare('DELETE FROM oauth_pending').run();
}
