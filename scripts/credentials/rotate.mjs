/**
 * Re-seals v2 provider credentials from one FORGE_SECRET_KEY to another.
 *
 * Required environment:
 *   FORGE_PREVIOUS_SECRET_KEY  the secret the rows are sealed under now
 *   FORGE_SECRET_KEY           the secret they should be sealed under after
 *
 * All v1 rows are reported and left alone. Only file-key v1 rows remain
 * readable after the secret changes; legacy env-key v1 rows are not migrated.
 * Exits non-zero when any v2 row could not be opened with the previous secret.
 *
 * Usage: bun run credentials:rotate
 */
import { getStore } from '../../lib/db/store.ts';

const fromSecret = process.env.FORGE_PREVIOUS_SECRET_KEY;
const toSecret = process.env.FORGE_SECRET_KEY;

if (!fromSecret || !toSecret) {
  console.error('');
  console.error('[forge] credentials:rotate needs both secrets:');
  console.error('[forge]   FORGE_PREVIOUS_SECRET_KEY  current secret (to open the rows)');
  console.error('[forge]   FORGE_SECRET_KEY           new secret (to re-seal them)');
  console.error('');
  process.exit(2);
}
if (fromSecret === toSecret) {
  console.error('[forge] The previous and new secrets are identical; nothing to rotate.');
  process.exit(2);
}

const store = getStore();
try {
  const result = store.rotateCredentialSecrets(fromSecret, toSecret);
  console.log(`[forge] rotated ${result.rotated} credential(s) to the new secret.`);
  if (result.skipped > 0) {
    console.log(
      `[forge] skipped ${result.skipped} v1 credential(s): rotation leaves v1 rows alone, and legacy env-key v1 rows will not decrypt under the new secret.`,
    );
  }
  if (result.failed > 0) {
    console.error(
      `[forge] ${result.failed} v2 credential(s) could not be opened with the previous secret: ${result.failedProviders.join(', ')}`,
    );
    console.error('[forge] They were left untouched; check FORGE_PREVIOUS_SECRET_KEY.');
    process.exitCode = 1;
  }
} finally {
  store.close();
}
