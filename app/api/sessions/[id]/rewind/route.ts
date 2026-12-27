import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { isSessionRunning, isWorkspaceRunning } from '@/lib/agent/session-runner';
import { restoreSnapshotFiles } from '@/lib/agent/snapshots';
import { getStore } from '@/lib/db';
import { resolveWorkspaceForSession, snapshotBoundWorkspace } from '@/lib/session-workspace';
import { fitSessionResponse, sessionWrapperOverheadBytes } from '@/lib/session-response';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { sameWorkspacePath, WorkspaceError } from '@/lib/workspace';

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const schema = z.object({
  messageId: z.string().min(1).max(200),
  /** code: restore files only; conversation: drop later messages; both. */
  mode: z.enum(['code', 'conversation', 'both']),
});

/**
 * Rewind: restore workspace files and/or the conversation to a
 * message boundary. File restore replays every snapshot recorded after the
 * anchor message in reverse order, so the workspace lands exactly in its
 * pre-anchor state (capped files are reported as skipped, never guessed).
 * Both guards run before any write: a sibling run in the same workspace
 * blocks the restore, and every snapshot must have been captured in the
 * folder the session resolves to today (a project folder move must not
 * replay the old folder's files into the new one).
 */

export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(schema, body);
  if (!parsed.success) return apiError(parsed.error);

  const store = getStore();
  const session = store.getSession(id);
  if (!session) return apiError('Session not found.', 404);
  if (isSessionRunning(id)) {
    return apiError('Stop the running agent before rewinding.', 409);
  }

  const anchor = session.messages.find((message) => message.id === parsed.data.messageId);
  if (!anchor) return apiError('Message not found in this session.', 404);

  const wantsCode = parsed.data.mode === 'code' || parsed.data.mode === 'both';
  const wantsConversation = parsed.data.mode === 'conversation' || parsed.data.mode === 'both';

  let restored = 0;
  let removed = 0;
  let removedFiles = 0;
  const skipped: string[] = [];

  if (wantsCode) {
    let workspacePath: string;
    try {
      // Deleted-root recovery recreates the folder to restore into it;
      // an existing replacement/retargeted folder still rejects above.
      workspacePath = resolveWorkspaceForSession(store, session, {
        allowMissingScratchFolder: true,
      });
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'WORKSPACE_CHANGED') {
        return apiError(
          'These snapshots were captured in a different workspace folder. Rewinding files would restore them into the wrong folder, so nothing was changed.',
          409,
        );
      }
      return apiError(error instanceof Error ? error.message : 'Workspace unavailable.', 400);
    }
    if (isWorkspaceRunning(workspacePath, id)) {
      return apiError(
        'Another session is running in this workspace. Stop that run before rewinding files.',
        409,
      );
    }
    const snapshots = store.listSnapshotsAfter(id, parsed.data.messageId);
    for (const snapshot of snapshots) {
      const bound = snapshotBoundWorkspace(snapshot.workspacePath, session);
      if (bound === null || !sameWorkspacePath(bound, workspacePath)) {
        return apiError(
          'These snapshots were captured in a different workspace folder. Rewinding files would restore them into the wrong folder, so nothing was changed.',
          409,
        );
      }
    }
    // Replay in reverse so the oldest before-state wins.
    for (const snapshot of snapshots.reverse()) {
      const report = restoreSnapshotFiles(workspacePath, snapshot.files);
      restored += report.restored;
      removedFiles += report.removed;
      skipped.push(...report.skipped);
    }
  }

  let removedMessages = 0;
  if (wantsConversation) {
    // Second guard for the unsupported multi-process topology (the first
    // check plus this synchronous section leave no await for a local run
    // to start in between): if a run did claim the session, file restore
    // above has already been applied, so refuse only the transcript cut.
    if (isSessionRunning(id)) {
      return apiError(
        'A run started during the rewind; files may already have been restored, but the conversation was not changed.',
        409,
      );
    }
    const truncated = store.truncateMessagesFrom(id, parsed.data.messageId);
    removedMessages = truncated.messages;
    removed = truncated.toolCalls;
  }

  const detail = store.getSession(id);
  const result = {
    ok: true,
    mode: parsed.data.mode,
    restoredFiles: restored,
    removedFiles,
    removedMessages,
    removedToolCalls: removed,
    skippedPaths: [...new Set(skipped)].slice(0, 50),
    session: {},
  };
  return json({
    ...result,
    session: fitSessionResponse(
      detail!,
      undefined,
      sessionWrapperOverheadBytes(result),
      collectGuardedSecrets(),
    ).session,
  });
}
