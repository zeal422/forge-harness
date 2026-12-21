import { apiError, assertSameOrigin, json, safeJsonBody } from '@/lib/api';
import {
  abortSessionRun,
  isSessionRunning,
  queueSessionMessage,
  reconcileStaleSessionRun,
  startSessionRun,
} from '@/lib/agent/session-runner';
import { MAX_MESSAGE_BODY_BYTES, sanitizeImages } from '@/lib/agent/images';
import { effectiveBodyLimit, getBootId, isVercelDeployment } from '@/lib/deploy-target';
import type { AgentEvent } from '@/lib/agent/types';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { redactText } from '@/lib/security/redact';
import { getStore } from '@/lib/db';

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = 'force-dynamic';
// Pin (not extend) the platform duration uniformly across API routes for grouping.
export const maxDuration = 300;

export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const bodyLimit = effectiveBodyLimit(MAX_MESSAGE_BODY_BYTES);
  const body = await safeJsonBody(req, { maxBytes: bodyLimit });
  if (body === null) {
    return apiError(
      `Message exceeds the ${Math.round(bodyLimit / 1_000_000)} MB limit (text plus images).`,
      413,
    );
  }
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  if (!content && !Array.isArray(body.images)) {
    return apiError('Message content is required.', 400);
  }
  if (content.length > 100_000) return apiError('Message exceeds the 100k character limit.', 413);
  const sanitized = sanitizeImages(body.images);
  if ('error' in sanitized) return apiError(sanitized.error, 400);

  const session = getStore().getSession(id);
  if (!session) return apiError('Session not found.', 404);

  const requestedMode =
    body.permissionMode === 'auto' ||
    body.permissionMode === 'default' ||
    body.permissionMode === 'plan'
      ? body.permissionMode
      : undefined;
  // Vercel mode is auto-only: approvals and questions live in one instance's
  // registry and cannot be answered reliably from another.
  if (isVercelDeployment() && (requestedMode ?? session.permissionMode) !== 'auto') {
    return apiError(
      'This deployment runs in auto permission mode. Switch to Auto or use a local instance for default/plan modes.',
      409,
    );
  }

  // Mid-run steering: while a run is active the message is queued and
  // delivered to the agent at the next turn boundary. Images only
  // ride along on a fresh run; steering stays text-only.
  const queued = isSessionRunning(id);
  if (queued) {
    const accepted = queueSessionMessage(id, content);
    if (!accepted) return apiError('This session already has an active run.', 409);
    return json({ ok: true, queued: true });
  }

  // Persisted `running` with no local run: the helper reconciles provably
  // stale records and reports only credibly active runs, which would fork
  // the session if a second start proceeded here.
  if (reconcileStaleSessionRun(session)) {
    return apiError(
      'This session has a run in progress on another instance. Wait for it to finish or reload.',
      409,
    );
  }

  const model = typeof body.model === 'string' ? body.model : undefined;
  const providerId = typeof body.providerId === 'string' ? body.providerId : undefined;
  const permissionMode = requestedMode;

  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  // Separate transport states: consumer cancel and request abort both stop
  // writes and clear transport resources, but neither aborts a claimed run
  // (reload/switch-away detach only); the finalizer still closes a
  // controller the consumer never cancelled.
  let consumerCancelled = false;
  let requestAborted = false;
  let controllerClosed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined = undefined;

  function stopTransport(): void {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    req.signal.removeEventListener('abort', onRequestAbort);
  }

  function closeResponse(): void {
    if (consumerCancelled || controllerClosed) return;
    controllerClosed = true;
    try {
      controller?.close();
    } catch {
      // Already closed by the platform.
    }
  }

  function transportStopped(): boolean {
    return consumerCancelled || requestAborted || controllerClosed;
  }

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      try {
        streamController.enqueue(encoder.encode(': connected\n\n'));
      } catch {
        controllerClosed = true;
      }
    },
    cancel() {
      consumerCancelled = true;
      stopTransport();
    },
  });

  const emit = (event: AgentEvent) => {
    if (transportStopped() || !controller) return;
    try {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    } catch {
      controllerClosed = true;
      stopTransport();
    }
  };

  heartbeat = setInterval(() => {
    if (transportStopped() || !controller) return;
    try {
      controller.enqueue(encoder.encode(': ping\n\n'));
    } catch {
      controllerClosed = true;
      stopTransport();
    }
  }, 15_000);

  // Listener first: an abort landing while the run starts (or before it
  // claims) must not be missed. Post-claim it only stops transport; the
  // already-aborted check in onRunClaimed covers the pre-claim window.
  function onRequestAbort(): void {
    requestAborted = true;
    stopTransport();
  }
  if (req.signal.aborted) {
    onRequestAbort();
  } else {
    req.signal.addEventListener('abort', onRequestAbort, { once: true });
  }

  void startSessionRun({
    sessionId: id,
    prompt: content,
    images: sanitized.images.length > 0 ? sanitized.images : undefined,
    model,
    providerId,
    permissionMode,
    emit,
    onRunClaimed: (runId) => {
      // Already-aborted before claim: abort the just-claimed run before
      // setup so no orphan run or prompt persists.
      if (req.signal.aborted) abortSessionRun(id, runId);
    },
  })
    .catch((error) => {
      const message = redactText(error instanceof Error ? error.message : String(error), {
        secrets: collectGuardedSecrets(),
      });
      emit({ type: 'error', message, fatal: true });
    })
    .finally(() => {
      stopTransport();
      closeResponse();
    });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(isVercelDeployment() ? { 'x-forge-boot-id': getBootId() } : {}),
    },
  });
}
