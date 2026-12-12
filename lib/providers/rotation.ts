import type { DatabaseSync } from 'node:sqlite';
import { decryptJsonWithSecret, encryptJsonWithSecret } from './crypto';

export interface CredentialRotationResult {
  /** v2 rows re-sealed under the new secret. */
  rotated: number;
  /** v1 rows are intentionally left alone; only file-key v1 rows stay readable across a secret change. */
  skipped: number;
  /** v2 rows the old secret could not open; they stay untouched. */
  failed: number;
  failedProviders: string[];
}

/**
 * Re-seals every v2 credential row from one operator secret to another.
 * All v1 rows are skipped. File-key v1 rows stay readable across a secret
 * change through the decrypt fallback. Legacy env-key v1 rows are not
 * migrated, so they stop decrypting under the new secret. A row that the
 * old secret cannot open (already rotated, or corrupted) is reported and left
 * untouched rather than aborting the whole rotation.
 */
export function rotateCredentialPayloads(
  db: DatabaseSync,
  fromSecret: string,
  toSecret: string,
): CredentialRotationResult {
  const rows = db
    .prepare("SELECT provider_id, payload FROM provider_credentials WHERE payload LIKE 'v2:%'")
    .all() as unknown as Array<{ provider_id: string; payload: string }>;
  const skippedRow = db
    .prepare("SELECT COUNT(*) AS n FROM provider_credentials WHERE payload LIKE 'v1:%'")
    .get() as unknown as { n: number };
  const update = db.prepare(
    'UPDATE provider_credentials SET payload = ?, updated_at = ? WHERE provider_id = ?',
  );

  const result: CredentialRotationResult = {
    rotated: 0,
    skipped: Number(skippedRow.n),
    failed: 0,
    failedProviders: [],
  };
  for (const row of rows) {
    try {
      const value = decryptJsonWithSecret<unknown>(fromSecret, row.payload);
      update.run(encryptJsonWithSecret(toSecret, value), new Date().toISOString(), row.provider_id);
      result.rotated += 1;
    } catch {
      result.failed += 1;
      result.failedProviders.push(row.provider_id);
    }
  }
  return result;
}

/**
 * Startup probe: v2 rows are bound to FORGE_SECRET_KEY, so when that secret is
 * absent they are undecryptable until it returns or they are rotated. Surfaced
 * at boot instead of only when a run tries to use the credential.
 */
export function countStrandedV2Credentials(db: DatabaseSync): number {
  if (process.env.FORGE_SECRET_KEY) return 0;
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM provider_credentials WHERE payload LIKE 'v2:%'")
    .get() as unknown as { n: number };
  return Number(row.n);
}
