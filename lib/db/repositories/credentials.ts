import type { DatabaseSync } from 'node:sqlite';
import type { ProviderCredential } from '../../providers/types';
import { decryptJson, encryptJson } from '../../providers/crypto';
import { now } from '../mappers';
import type { ProviderCredentialRow } from '../rows';
import type { ProviderCredentialSummary } from '../types';

export function setProviderCredential(
  db: DatabaseSync,
  providerId: string,
  credential: ProviderCredential,
): void {
  const timestamp = now();
  db.prepare(
    `INSERT INTO provider_credentials (provider_id, kind, payload, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider_id) DO UPDATE SET kind = excluded.kind, payload = excluded.payload, updated_at = excluded.updated_at`,
  ).run(providerId, credential.kind, encryptJson(credential), timestamp, timestamp);
}

export function getProviderCredential(
  db: DatabaseSync,
  providerId: string,
): ProviderCredential | null {
  const row = db
    .prepare('SELECT * FROM provider_credentials WHERE provider_id = ?')
    .get(providerId) as unknown as ProviderCredentialRow | undefined;
  if (!row) return null;
  try {
    return decryptJson<ProviderCredential>(row.payload);
  } catch {
    return null;
  }
}

export function deleteProviderCredential(db: DatabaseSync, providerId: string): boolean {
  const result = db
    .prepare('DELETE FROM provider_credentials WHERE provider_id = ?')
    .run(providerId);
  return Number(result.changes) > 0;
}

export function listProviderCredentials(db: DatabaseSync): ProviderCredentialSummary[] {
  const rows = db
    .prepare('SELECT provider_id, kind, updated_at FROM provider_credentials ORDER BY provider_id')
    .all() as unknown as Array<{ provider_id: string; kind: string; updated_at: string }>;
  return rows.map((row) => ({
    providerId: row.provider_id,
    kind: row.kind,
    updatedAt: row.updated_at,
  }));
}
