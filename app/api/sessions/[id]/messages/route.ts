import { apiError, assertSameOrigin, json, safeJsonBody } from '@/lib/api';
import {
  abortSessionRun,
  isSessionRunning,
  queueSessionMessage,
  startSessionRun,
} from '@/lib/agent/session-runner';
import { MAX_MESSAGE_BODY_BYTES, sanitizeImages } from '@/lib/agent/images';
import type { AgentEvent } from '@/lib/agent/types';
import { getStore } from '@/lib/db';

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = 'force-dynamic';

export async function POST(req: Request, context: RouteContext) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const { id } = await context.params;
  const body = await safeJsonBody(req, { maxBytes: MAX_MESSAGE_BODY_BYTES });
  if (body === null) {
    return apiError('Message exceeds the 12 MB limit (text plus images).', 413);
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

  // Mid-run steering: while a run is active the message is queued and
  // delivered to the agent at the next turn boundary. Images only
  // ride along on a fresh run; steering stays text-only.
  const queued = isSessionRunning(id);
  if (queued) {
    const accepted = queueSessionMessage(id, content);
    if (!accepted) return apiError('This session already has an active run.', 409);
    return json({ ok: true, queued: true });
  }

  const model = typeof body.model === 'string' ? body.model : undefined;
  const providerId = typeof body.providerId === 'string' ? body.providerId : undefined;
  const permissionMode =
    body.permissionMode === 'auto' ||
    body.permissionMode === 'default' ||
    body.permissionMode === 'plan'
      ? body.permissionMode
      : undefined;

  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      streamController.enqueue(encoder.encode(': connected\n\n'));
    },
    cancel() {
      closed = true;
      abortSessionRun(id);
    },
  });

  const emit = (event: AgentEvent) => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    } catch {
      closed = true;
    }
  };

  const heartbeat = setInterval(() => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(': ping\n\n'));
    } catch {
      closed = true;
    }
  }, 15_000);

  void startSessionRun({
    sessionId: id,
    prompt: content,
    images: sanitized.images.length > 0 ? sanitized.images : undefined,
    model,
    providerId,
    permissionMode,
    emit,
  })
    .catch((error) => {
      emit({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
        fatal: true,
      });
    })
    .finally(() => {
      clearInterval(heartbeat);
      if (!closed) {
        closed = true;
        try {
          controller?.close();
        } catch {
          // Already closed by the client.
        }
      }
    });

  const onDisconnect = () => {
    if (!closed) abortSessionRun(id);
  };
  req.signal.addEventListener('abort', onDisconnect, { once: true });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
