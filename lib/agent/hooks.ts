/**
 * HTTP hooks: forge.json can register URLs that
 * fire around tool calls and runs. A preToolUse hook blocks the call when it
 * answers a non-2xx status or a `{ decision: "deny" }` body, mirroring how
 * Claude Code treats PreToolUse responses. Hook failures never crash the run.
 */
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import type { HookConfig } from '../config';
import type { PermissionMode } from '../types';
import { assertPublicUrl, decodeBody, pinnedLookup, resolvePublicAddresses } from '../tools/web';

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
/** Headers coupled to a request body; dropped when a redirect rewrites to GET. */
const BODY_COUPLED_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'transfer-encoding',
]);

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

/**
 * Operator opt-in for private hook destinations. Read from the server
 * environment only: workspace config is attacker-controlled and must
 * never be able to widen where hooks may dial.
 */
function hookAllowPrivate(): boolean {
  const value = process.env.FORGE_HOOK_ALLOW_PRIVATE;
  return value === '1' || value === 'true';
}

/**
 * Validates one hook destination hop: http/https always, and public
 * addresses unless the operator opted in to private destinations.
 * Applied to the initial URL and every redirect target, so a public URL
 * cannot redirect the pinned transport into a private or non-http hop.
 */
export function validateHookDestination(url: string, allowPrivate: boolean): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Hook URLs must use http or https.');
  }
  if (!allowPrivate) assertPublicUrl(parsed.href);
  return parsed;
}

interface PinnedHookResponse {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array>;
  cancel: () => void;
}

/**
 * POSTs through node:http(s) dialing only the DNS records validated for
 * this hop, mirroring fetch_url pinning: a second unrestricted lookup at
 * connect time would reopen the rebinding window the validation closed.
 * Redirects are followed manually so every hop revalidates and repins.
 */
async function pinnedHookFetch(input: string, init?: RequestInit): Promise<Response> {
  const allowPrivate = hookAllowPrivate();
  // Internal callers always supply method, string body, headers, and signal.
  const requestInit = init as RequestInit;
  let current = input;
  let method = requestInit.method as string;
  let bodyText = requestInit.body as string | undefined;
  const headers = { ...(requestInit.headers as Record<string, string> | undefined) };
  for (let hop = 0; hop <= 5; hop += 1) {
    const parsed = validateHookDestination(current, allowPrivate);
    const records = await resolvePublicAddresses(parsed.hostname, { allowPrivate });
    const transport = await new Promise<PinnedHookResponse>((resolve, reject) => {
      const reqHeaders = { ...headers };
      if (bodyText !== undefined && method !== 'GET' && method !== 'HEAD') {
        reqHeaders['Content-Length'] = String(Buffer.byteLength(bodyText));
      }
      const request = parsed.protocol === 'https:' ? https.request : http.request;
      const req = request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
          port: parsed.port,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers: reqHeaders,
          // No pooling: the global agent keys sockets by host/port, so a
          // reused socket would bypass this hop's pinnedLookup records.
          agent: false,
          signal: requestInit.signal as AbortSignal,
          ...(records.length > 0 ? { lookup: pinnedLookup(records) } : {}),
        },
        (res) => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined) {
              responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
            }
          }
          const decoded = decodeBody(res, responseHeaders.get('content-encoding'));
          // decodeBody returns a stream.pipeline, whose destroy tears
          // down every chained transform and the source response. Tie
          // the original socket to the decoded stream's close as well
          // so every early-exit path (cap, timeout, cancel) closes it.
          if ((decoded as Readable) !== res) {
            (decoded as Readable).on('close', () => res.destroy());
          }
          resolve({
            status: res.statusCode as number,
            headers: responseHeaders,
            body: Readable.toWeb(decoded as Readable) as ReadableStream<Uint8Array>,
            cancel: () => {
              (decoded as Readable).destroy();
              res.destroy();
            },
          });
        },
      );
      req.on('error', reject);
      if (bodyText !== undefined && method !== 'GET' && method !== 'HEAD') req.write(bodyText);
      req.end();
    });
    const location = transport.headers.get('location');
    const isRedirect = [301, 302, 303, 307, 308].includes(transport.status);
    if (isRedirect && location) {
      transport.cancel();
      if (hop === 5) throw new Error('Hook redirected too many times.');
      current = new URL(location, current).href;
      if (transport.status !== 307 && transport.status !== 308) {
        method = 'GET';
        bodyText = undefined;
        // Drop every body-coupled header, not just Content-Type, so a
        // redirected GET can never carry stale body framing.
        for (const key of Object.keys(headers)) {
          if (BODY_COUPLED_HEADERS.has(key.toLowerCase())) {
            delete headers[key];
          }
        }
      }
      continue;
    }
    const nullBodyStatus =
      transport.status === 204 || transport.status === 205 || transport.status === 304;
    if (nullBodyStatus) transport.cancel();
    return new Response(nullBodyStatus ? null : transport.body, {
      status: transport.status,
      headers: transport.headers,
    });
  }
  throw new Error('Hook redirected too many times.');
}

/**
 * Reads a hook response under the character cap without buffering an
 * oversized body first: chunks decode incrementally (multibyte splits
 * stay intact), the reader is cancelled as soon as the cap is exceeded,
 * and the timeout promise bounds the read even for fetch impls that
 * ignore abort signals. Returns null for oversized bodies so status
 * handling still applies while the body itself is ignored.
 */
async function readHookBodyCapped(
  response: Response,
  timeout: Promise<never>,
): Promise<string | null> {
  const body = response.body as { getReader?: unknown } | null;
  if (body && typeof body.getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    let readFinished = false;
    let cancelStarted = false;
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), timeout]);
        if (done) {
          readFinished = true;
          break;
        }
        text += decoder.decode(value as Uint8Array, { stream: true });
        if (text.length > HOOK_RESPONSE_MAX_CHARS) {
          // Race the cancellation against the same timeout: a body
          // source whose cancel never settles must not hold the hook
          // past its deadline. A timeout here means the oversized body
          // is ignored like any other over-cap body, so the response
          // status still reaches the caller instead of being discarded.
          cancelStarted = true;
          try {
            await Promise.race([reader.cancel().catch(() => undefined), timeout]);
          } catch {
            // Timed out cancelling: fall through to the ignored body.
          }
          return null;
        }
      }
      text += decoder.decode();
      return text.length > HOOK_RESPONSE_MAX_CHARS ? null : text;
    } catch {
      // Timeout or read/decode error after headers arrived: the body is
      // ignored, but the received status must survive to the caller.
      return null;
    } finally {
      // An unfinished read (timeout or error exits) still holds the lock
      // with a pending read: start cancellation without awaiting it, so
      // a hanging or rejecting cancel cannot delay past the deadline or
      // surface as an unhandled rejection, then release what we can.
      if (!readFinished && !cancelStarted) {
        cancelStarted = true;
        try {
          void reader.cancel().catch(() => undefined);
        } catch {
          // Cancellation could not even start; releasing below is all that remains.
        }
      }
      try {
        reader.releaseLock();
      } catch {
        // Already released, cancelled above, or a read is still pending.
      }
    }
  }
  if (typeof response.text === 'function') {
    try {
      const raw = await Promise.race([response.text(), timeout]);
      return raw.length > HOOK_RESPONSE_MAX_CHARS ? null : raw;
    } catch {
      // Same rule as the streamed path: ignore the body, keep the status.
      return null;
    }
  }
  return '';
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
    // Injected impls (tests, embeddings) bypass the pinned transport, so
    // the literal public-address check still applies to them. The pinned
    // transport revalidates every hop itself.
    if (fetchImpl !== pinnedHookFetch) validateHookDestination(url, hookAllowPrivate());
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
    const raw = await readHookBodyCapped(response, timeout);
    if (raw !== null) {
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
    // Destroy the pinned socket on every exit: cancelling the decoded
    // body stream alone leaves its source response and socket open on
    // early exits (oversize cancel, null-body statuses).
    timeoutController.abort();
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
  const fetchImpl = options.fetchImpl ?? pinnedHookFetch;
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
  const fetchImpl = options.fetchImpl ?? pinnedHookFetch;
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
  const fetchImpl = options.fetchImpl ?? pinnedHookFetch;
  const body = {
    event: 'runEnd',
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...payload,
  };
  await Promise.all(urls.map((url) => postJson(url, body, fetchImpl, options.signal)));
}
