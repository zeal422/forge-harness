import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { isSessionRunning } from '@/lib/agent/session-runner';
import { restoreSnapshotFiles } from '@/lib/agent/snapshots';
import { getStore } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';
import { fitSessionResponse, sessionWrapperOverheadBytes } from '@/lib/session-response';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';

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
    const snapshots = store.listSnapshotsAfter(id, parsed.data.messageId);
    // Replay in reverse so the oldest before-state wins.
    for (const snapshot of snapshots.reverse()) {
      const report = restoreSnapshotFiles(getWorkspacePath(id), snapshot.files);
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
