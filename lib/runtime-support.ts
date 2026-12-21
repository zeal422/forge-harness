/**
 * Supported Node.js runtime contract. Transaction ownership checks use
 * `DatabaseSync.isTransaction`, added in Node 22.16.0 and absent from the
 * whole Node 23 line, so supported runtimes are 22.16+ on the 22.x line
 * or 24+. `SUPPORTED_NODE_RANGE` is the single source for the range and
 * must match `engines.node` in package.json (tested).
 */
export const SUPPORTED_NODE_RANGE = '>=22.16 <23 || >=24';

/** True for `v22.16.0`-shaped versions inside the supported range. */
export function isSupportedNodeVersion(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return (major === 22 && minor >= 16) || major >= 24;
}

/**
 * Throws when a DatabaseSync handle cannot report transaction state, so
 * nested-transaction joining and quiet rollback stay sound instead of
 * silently degrading on runtimes without `isTransaction`.
 */
export function assertSqliteTransactionSupport(db: { isTransaction?: unknown }): void {
  if (typeof db.isTransaction !== 'boolean') {
    throw new Error(
      'DatabaseSync.isTransaction is unavailable in this runtime. Transaction ownership ' +
        `requires Node ${SUPPORTED_NODE_RANGE} (22.16+ on the 22.x line, or 24+); ` +
        'Node 23 and earlier 22.x releases cannot report transaction state.',
    );
  }
}

/** Fails fast when the running Node version or SQLite handle is unsupported. */
export function assertSupportedRuntime(
  version: string = process.version,
  db?: { isTransaction?: unknown },
): void {
  if (!isSupportedNodeVersion(version)) {
    throw new Error(
      `Unsupported Node.js runtime ${version}. Forge requires ${SUPPORTED_NODE_RANGE}: ` +
        '22.16 or newer on the 22.x line, or 24 or newer (Node 23 lacks DatabaseSync.isTransaction).',
    );
  }
  if (db !== undefined) assertSqliteTransactionSupport(db);
}
