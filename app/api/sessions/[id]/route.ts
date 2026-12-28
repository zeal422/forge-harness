import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import {
  abortSessionRun,
  getPendingInteractions,
  isSessionRunning,
  reconcileStaleSessionRun,
} from '@/lib/agent/session-runner';
import { getProviderPreset } from '@/lib/providers/registry';
import { canonicalPathOrNull, managedWorkspacePath } from '@/lib/workspace';
import {
  birthtimeCapability,
  identityMatchesStat,
  isDeletableScratchWorkspace,
  isManagedWorkspaceReferenced,
  recoverStrandedClaims,
  resolveWorkspaceForSession,
} from '@/lib/session-workspace';
import { fitSessionResponse } from '@/lib/session-response';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { isVercelDeployment } from '@/lib/deploy-target';
export const maxDuration = 300;
const updateSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  model: z.string().min(1).max(120).optional(),
  providerId: z.string().min(1).max(60).optional(),
  permissionMode: z.enum(['auto', 'default', 'plan']).optional(),
  systemPrompt: z.string().max(20_000).nullable().optional(),
});
type RouteContext = { params: Promise<{ id: string }> };
export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const session = getStore().getSession(id);
  if (!session) return apiError('Session not found', 404);
  // Reconcile a persisted `running` no local run owns (e.g. the process
  // that claimed it died): polling clients must converge, not wait forever.
  const current = reconcileStaleSessionRun(session)
    ? session
    : (getStore().getSession(id) ?? session);
  // Pending approvals/questions survive page reloads in the registry; expose
  // them here so a client that re-opened a running session can still act.
  // One snapshot feeds both pending listings and session serialization
  // so the whole response masks with a consistent secret set.
  const secrets = collectGuardedSecrets();
  const pending = getPendingInteractions(id, secrets);
  return json(fitSessionResponse(current, pending, 0, secrets));
}
export async function PATCH(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(updateSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  if (parsed.data.providerId && !getProviderPreset(parsed.data.providerId)) {
    return apiError('Unknown providerId.', 400);
  }
  // Original-field active-run guard, checked before Vercel coercion can
  // insert an `auto` the caller never supplied: explicit mode PATCHes
  // during a run are rejected in this process's registry, while
  // title/model/provider/prompt-only PATCHes proceed on every deployment.
  const permissionModeSupplied = parsed.data.permissionMode !== undefined;
  if (permissionModeSupplied && isSessionRunning(id)) {
    return apiError('Permission mode cannot be changed while a run is active.', 409);
  }
  // Vercel mode is auto-only: a PATCH must not persist a mode the run-start
  // gate will then refuse on the next send.
  if (isVercelDeployment()) parsed.data.permissionMode = 'auto';
  const session = getStore().updateSession(id, parsed.data);
  if (!session) return apiError('Session not found', 404);
  return json(fitSessionResponse(session, undefined, 0, collectGuardedSecrets()));
}
export async function DELETE(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  abortSessionRun(id);
  // Abort only flags the run; give the loop a moment to unwind so in-flight
  // tools cannot recreate files inside a workspace we are about to remove.
  for (let waited = 0; waited < 30; waited += 1) {
    if (!isSessionRunning(id)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Guarded delete: never remove the row or workspace under a run that
  // has not terminated on this instance (local registry, or a fresh
  // persisted running claim reconciled through the Vercel age rule).
  if (isSessionRunning(id)) {
    return apiError(
      'The session run is still stopping. Try again after it finishes.',
      409,
      undefined,
      'run-stopping',
    );
  }
  const observed = getStore().getSession(id);
  if (!observed) return apiError('Session not found', 404);
  if (reconcileStaleSessionRun(observed)) {
    return apiError(
      'The session run is still stopping. Try again after it finishes.',
      409,
      undefined,
      'run-stopping',
    );
  }
  // Only a Forge-managed scratch directory is removed, and only when no
  // project or other session still references that folder. Project sessions
  // (attached, or detached by unregistering with a folder snapshot) keep
  // every file on disk: the folder is the user's, never the session's. A
  // registered project whose folder is this scratch directory keeps it too.
  const managed = managedWorkspacePath(id);
  if (
    isDeletableScratchWorkspace(observed, managed) &&
    !isManagedWorkspaceReferenced(getStore(), managed, id)
  ) {
    // Deletion binds to the recorded identity: canonical parent must
    // match and a real folder must be the recorded directory, else 409.
    let identity = getStore().getScratchWorkspaceIdentity(id);
    if (!identity) {
      // Pre-v6 row: initialize once through normal resolution, then re-read.
      try {
        resolveWorkspaceForSession(getStore(), observed);
      } catch {
        // Unproven below.
      }
      identity = getStore().getScratchWorkspaceIdentity(id);
    }
    const parent = canonicalPathOrNull(path.dirname(managed));
    if (!identity || parent === null || parent !== path.dirname(identity.canonicalPath)) {
      return apiError(
        'The scratch workspace identity no longer matches this session; refusing to delete it.',
        409,
        undefined,
        'workspace-changed',
      );
    }
    // Remove first through the descriptor-pinned parent: only confirmed
    // removal (or absent folder, or an unfollowed final symlink) may clear
    // trust/session rows; failures keep both for retry.
    let removalFailed = false;
    let identityMismatch = false;
    let fdParent: number | null = null;
    let cleanupDir: string | null = null;
    try {
      fdParent = fs.openSync(
        parent,
        fs.constants.O_RDONLY |
          fs.constants.O_DIRECTORY |
          fs.constants.O_NONBLOCK |
          fs.constants.O_NOFOLLOW,
      );
      if (!fs.fstatSync(fdParent).isDirectory()) {
        identityMismatch = true;
      }
      let pinnedPath = identity.canonicalPath;
      if (!identityMismatch) {
        try {
          if (fs.readlinkSync(`/proc/self/fd/${fdParent}`) === parent) {
            pinnedPath = `/proc/self/fd/${fdParent}/${path.basename(identity.canonicalPath)}`;
          } else {
            identityMismatch = true;
          }
        } catch {
          // No readable procfs means no pinned removal can be proven:
          // fail closed below instead of falling back to path-based
          // deletion a retarget could redirect.
          identityMismatch = true;
        }
      }
      if (!identityMismatch) {
        let stat: fs.Stats | null = null;
        try {
          stat = fs.lstatSync(pinnedPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          // Already absent — unless an earlier failed deletion stranded
          // the claimed folder: recover only dev/ino-verified claims.
          const recovered = recoverStrandedClaims(fdParent, identity);
          if (recovered === 'mismatch') identityMismatch = true;
          else if (recovered === 'failed') removalFailed = true;
        }
        if (stat?.isSymbolicLink()) {
          // Replacement link: never follow it. The target survives; the
          // original scratch trust key below still clears.
        } else if (stat?.isDirectory()) {
          const current = fs.statSync(pinnedPath, { bigint: true });
          if (!identityMatchesStat(identity, current, birthtimeCapability(parent))) {
            identityMismatch = true;
          } else {
            // Claim into an exclusive cleanup dir in the pinned parent,
            // re-verify there, then remove: a post-stat swap strands the
            // replacement in the claimed slot, where re-stat catches it.
            cleanupDir = fs.mkdtempSync(`/proc/self/fd/${fdParent}/.forge-delete-`);
            const claimedPath = path.join(cleanupDir, path.basename(identity.canonicalPath));
            fs.renameSync(pinnedPath, claimedPath);
            let claimedStat: fs.BigIntStats | null = null;
            try {
              claimedStat = fs.statSync(claimedPath, { bigint: true });
            } catch {
              // Verification failed after the claim rename: roll the
              // folder back before reporting the removal failure.
              try {
                fs.renameSync(claimedPath, pinnedPath);
              } catch {
                // Stranded: the next DELETE recovers it via the scan above.
              }
              removalFailed = true;
            }
            if (claimedStat) {
              if (!identityMatchesStat(identity, claimedStat, birthtimeCapability(parent))) {
                try {
                  fs.renameSync(claimedPath, pinnedPath);
                } catch {
                  // Stranded replacement: next attempt fails closed on scan.
                }
                identityMismatch = true;
              } else {
                try {
                  fs.rmSync(claimedPath, { recursive: true, force: true });
                } catch (error) {
                  try {
                    fs.renameSync(claimedPath, pinnedPath);
                  } catch {
                    // Stranded claimed folder: next DELETE recovers via scan.
                  }
                  throw error;
                }
              }
            }
          }
        } else if (stat) {
          removalFailed = true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') removalFailed = true;
    } finally {
      if (cleanupDir !== null) {
        try {
          fs.rmdirSync(cleanupDir);
        } catch {
          // Non-empty (stranded claimed folder) or already gone: the
          // non-recursive rmdir above can never delete unverified content.
        }
      }
      if (fdParent !== null) {
        try {
          fs.closeSync(fdParent);
        } catch {
          // Best effort: the removal outcome above is what matters.
        }
      }
    }
    if (identityMismatch) {
      return apiError(
        'The scratch workspace identity no longer matches this session; refusing to delete it.',
        409,
        undefined,
        'workspace-changed',
      );
    }
    if (removalFailed) {
      return apiError(
        'The scratch workspace could not be removed; the session was kept for retry.',
        500,
      );
    }
    // Session, scoped rules, and scratch trust clear atomically: a
    // failed delete keeps all three for retry instead of clearing trust
    // under a surviving session.
    if (!getStore().deleteSessionWithTrustKey(id, identity.canonicalPath)) {
      return apiError('Session not found', 404);
    }
    return json({ ok: true });
  }
  if (!getStore().deleteSession(id)) return apiError('Session not found', 404);
  return json({ ok: true });
}
