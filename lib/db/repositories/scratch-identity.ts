import type { DatabaseSync } from 'node:sqlite';

export interface ScratchWorkspaceIdentity {
  canonicalPath: string;
  dev: bigint;
  ino: bigint;
  /**
   * Filesystem birth time in nanoseconds when the platform reports one,
   * else null. Enforced only when recorded nonzero: a recreated folder
   * at the same path has a different birth time even if its device and
   * inode numbers were reused, while filesystems without birth time
   * keep the dev/ino-only check.
   */
  birthtimeNs?: bigint | null;
}

export function getScratchWorkspaceIdentity(
  db: DatabaseSync,
  sessionId: string,
): ScratchWorkspaceIdentity | null {
  const row = db
    .prepare(
      'SELECT scratch_workspace_path, scratch_workspace_dev, scratch_workspace_ino, scratch_workspace_birth_ns FROM sessions WHERE id = ?',
    )
    .get(sessionId) as unknown as
    | {
        scratch_workspace_path: string | null;
        scratch_workspace_dev: string | null;
        scratch_workspace_ino: string | null;
        scratch_workspace_birth_ns: string | null;
      }
    | undefined;
  if (!row?.scratch_workspace_path || !row.scratch_workspace_dev || !row.scratch_workspace_ino) {
    return null;
  }
  try {
    let birthtimeNs: bigint | null = null;
    if (row.scratch_workspace_birth_ns) {
      const parsed = BigInt(row.scratch_workspace_birth_ns);
      birthtimeNs = parsed > 0n ? parsed : null;
    }
    return {
      canonicalPath: row.scratch_workspace_path,
      dev: BigInt(row.scratch_workspace_dev),
      ino: BigInt(row.scratch_workspace_ino),
      birthtimeNs,
    };
  } catch {
    return null;
  }
}

/** Records the identity once; an existing record is never rebound. */
export function recordScratchWorkspaceIdentity(
  db: DatabaseSync,
  sessionId: string,
  identity: ScratchWorkspaceIdentity,
): boolean {
  const result = db
    .prepare(
      `UPDATE sessions SET scratch_workspace_path = ?, scratch_workspace_dev = ?, scratch_workspace_ino = ?, scratch_workspace_birth_ns = ?
       WHERE id = ? AND scratch_workspace_path IS NULL`,
    )
    .run(
      identity.canonicalPath,
      identity.dev.toString(),
      identity.ino.toString(),
      identity.birthtimeNs ? identity.birthtimeNs.toString() : null,
      sessionId,
    );
  return Number(result.changes) > 0;
}

/** Transitions a recorded identity only from the exact expected record. */
export function transitionScratchWorkspaceIdentity(
  db: DatabaseSync,
  sessionId: string,
  expected: ScratchWorkspaceIdentity,
  next: ScratchWorkspaceIdentity,
): boolean {
  // getScratchWorkspaceIdentity normalizes a stored birth_ns of '0'
  // to null, so an expected null must match SQL NULL or stored zero;
  // a nonzero expected birth still compares exactly.
  const expectedBirth = expected.birthtimeNs ? expected.birthtimeNs.toString() : null;
  const birthPredicate =
    expectedBirth === null
      ? `(scratch_workspace_birth_ns IS NULL OR scratch_workspace_birth_ns = '0')`
      : `scratch_workspace_birth_ns = ?`;
  const result = db
    .prepare(
      `UPDATE sessions SET scratch_workspace_path = ?, scratch_workspace_dev = ?, scratch_workspace_ino = ?, scratch_workspace_birth_ns = ?
       WHERE id = ? AND scratch_workspace_path = ? AND scratch_workspace_dev = ? AND scratch_workspace_ino = ? AND ${birthPredicate}`,
    )
    .run(
      next.canonicalPath,
      next.dev.toString(),
      next.ino.toString(),
      next.birthtimeNs ? next.birthtimeNs.toString() : null,
      sessionId,
      expected.canonicalPath,
      expected.dev.toString(),
      expected.ino.toString(),
      ...(expectedBirth === null ? [] : [expectedBirth]),
    );
  return Number(result.changes) > 0;
}
