/**
 * HTTP hooks: forge.json can register URLs that
 * fire around tool calls and runs. A preToolUse hook blocks the call when it
 * answers a non-2xx status or a `{ decision: "deny" }` body, mirroring how
 * Claude Code treats PreToolUse responses. Hook failures never crash the run.
 */
import type { HookConfig } from '../config';
import type { PermissionMode } from '../types';

export type { HookConfig };

/**
 * Project hooks never fire in plan mode: plan is read-only and runs no
 * project-controlled execution, whoever drives the loop (session runner,
 * subagent narrowing, or a direct caller). Every other mode keeps hooks.
 */
export function effectiveHooks(
  hooks: HookConfig | undefined,
  mode: PermissionMode,
): HookConfig | undefined {
  return mode === 'plan' ? undefined : hooks;
}

const HOOK_TIMEOUT_MS = 5_000;
/** Tool output included in hook payloads is capped so huge results don't fan out. */
const HOOK_OUTPUT_CHARS = 4_000;
/** Hook response bodies are tiny JSON documents; anything bigger is ignored. */
const HOOK_RESPONSE_MAX_CHARS = 100_000;

export interface HookToolPayload {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface HookVerdict {
  blocked: boolean;
  reason?: string;
}

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

interface HookResponseInfo {
  ok: boolean;
  status: number;
  body: unknown;
}

async function postJson(
  url: string,
  payload: unknown,
  fetchImpl: FetchImpl,
  signal: AbortSignal,
): Promise<HookResponseInfo | null> {
  // The timeout both aborts the in-flight request (so real sockets die) and
  // settles the race (so injectable fetch impls that ignore signals still
  // resolve), and the timer never outlives the call.
  const timeoutController = new AbortController();
  const onOuterAbort = () => timeoutController.abort();
  signal.addEventListener('abort', onOuterAbort, { once: true });
  let timeoutReject!: (error: Error) => void;
  const timeout = new Promise<never>((_, reject) => {
    timeoutReject = reject;
  });
  const timeoutHandle = setTimeout(() => {
    timeoutController.abort();
    timeoutReject(new Error(`Hook timed out after ${HOOK_TIMEOUT_MS}ms.`));
  }, HOOK_TIMEOUT_MS);
  try {
    const response = await Promise.race([
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: timeoutController.signal,
      }),
      timeout,
    ]);
    let body: unknown = null;
    const raw = await response.text();
    if (raw.length <= HOOK_RESPONSE_MAX_CHARS) {
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        body = null;
      }
    }
    return { ok: response.ok, status: response.status, body };
  } catch {
    // Network errors, timeouts and aborts never block or crash the run.
    return null;
  } finally {
    clearTimeout(timeoutHandle);
    signal.removeEventListener('abort', onOuterAbort);
  }
}

function denyFromResponse(info: HookResponseInfo): string | null {
  if (info.body && typeof info.body === 'object' && !Array.isArray(info.body)) {
    const body = info.body as { decision?: unknown; reason?: unknown };
    if (body.decision === 'deny') {
      return typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 500)
        : `Blocked by hook (status ${info.status}).`;
    }
  }
  return null;
}

/**
 * Fires every preToolUse hook in parallel. The call is blocked when any hook
 * returns non-2xx or a `{ decision: "deny" }` body; unreachable hooks pass.
 */
export async function firePreToolUseHooks(
  urls: readonly string[],
  payload: HookToolPayload,
  options: { signal: AbortSignal; fetchImpl?: FetchImpl; runId?: string; sessionId?: string },
): Promise<HookVerdict> {
  if (urls.length === 0) return { blocked: false };
  const fetchImpl = options.fetchImpl ?? fetch;
  const body = {
    event: 'preToolUse',
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...payload,
  };
  const responses = await Promise.all(
    urls.map((url) => postJson(url, body, fetchImpl, options.signal)),
  );
  for (const info of responses) {
    if (!info) continue;
    const reason = denyFromResponse(info);
    if (reason) return { blocked: true, reason };
    if (!info.ok) {
      return { blocked: true, reason: `Blocked by hook (status ${info.status}).` };
    }
  }
  return { blocked: false };
}

/** Fires postToolUse hooks; results and failures are ignored. */
export async function firePostToolUseHooks(
  urls: readonly string[],
  payload: HookToolPayload & { status: string; output: string; durationMs: number | null },
  options: { signal: AbortSignal; fetchImpl?: FetchImpl; runId?: string; sessionId?: string },
): Promise<void> {
  if (urls.length === 0) return;
  const fetchImpl = options.fetchImpl ?? fetch;
  const body = {
    event: 'postToolUse',
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...payload,
    output: payload.output.slice(0, HOOK_OUTPUT_CHARS),
  };
  await Promise.all(urls.map((url) => postJson(url, body, fetchImpl, options.signal)));
}

/** Fires runEnd hooks; results and failures are ignored. */
export async function fireRunEndHooks(
  urls: readonly string[],
  payload: { status: string; stats: Record<string, unknown> },
  options: { signal: AbortSignal; fetchImpl?: FetchImpl; runId?: string; sessionId?: string },
): Promise<void> {
  if (urls.length === 0) return;
  const fetchImpl = options.fetchImpl ?? fetch;
  const body = {
    event: 'runEnd',
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...payload,
  };
  await Promise.all(urls.map((url) => postJson(url, body, fetchImpl, options.signal)));
}
