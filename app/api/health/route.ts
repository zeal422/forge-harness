import { json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { SCHEMA_VERSION } from '@/lib/db/schema';
import { isAnyProviderConfigured } from '@/lib/providers/credentials';
export const maxDuration = 300;

/**
 * Self-hosting health probe. Everything sensitive is reported as a boolean —
 * never the token, secret, or filesystem paths — so the endpoint stays safe to
 * curl from anywhere that can reach it.
 */
export async function GET() {
  let dbOk = false;
  let sweeperRunning = false;
  let schemaApplied = 0;
  let llmConfigured = false;
  let strandedCredentials = 0;
  try {
    const store = getStore();
    store.listSessions();
    dbOk = true;
    sweeperRunning = store.sweeperRunning;
    schemaApplied = store.schemaApplied();
    llmConfigured = isAnyProviderConfigured(store);
    strandedCredentials = store.countStrandedV2Credentials();
  } catch {
    dbOk = false;
  }
  return json({
    ok: dbOk,
    db: dbOk,
    llmConfigured,
    strandedCredentials,
    gate: Boolean(process.env.FORGE_ACCESS_TOKEN),
    secret: Boolean(process.env.FORGE_SECRET_KEY),
    schemaVersion: SCHEMA_VERSION,
    schemaApplied,
    sweeper: sweeperRunning,
    timestamp: new Date().toISOString(),
  });
}
