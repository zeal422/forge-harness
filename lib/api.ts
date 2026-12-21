import type { z } from 'zod';
import { proxiesAreTrusted } from './access-token';
import { getBootId, isVercelDeployment } from './deploy-target';

/** Hard cap for JSON request bodies; anything larger is rejected unread. */
const MAX_BODY_BYTES = 1_000_000;

// Stamps the serving process's boot id on Vercel responses so cross-instance
// diagnosis can compare create versus send requests. The header must come
// from the route process, never from proxy.ts, which runs in its own
// function process on Vercel and would stamp a different instance.
function withBootId(headers?: HeadersInit): Headers | undefined {
  if (!isVercelDeployment()) return headers ? new Headers(headers) : undefined;
  const merged = new Headers(headers);
  merged.set('x-forge-boot-id', getBootId());
  return merged;
}

export function json<T>(data: T, init?: ResponseInit): Response {
  return Response.json(data, { ...init, headers: withBootId(init?.headers) });
}

export function apiError(
  message: string,
  status = 400,
  headers?: HeadersInit,
  code?: string,
): Response {
  return Response.json(code !== undefined ? { error: message, code } : { error: message }, {
    status,
    headers: withBootId(headers),
  });
}

export async function parseJsonBody(
  req: Request,
  options: { maxBytes?: number } = {},
): Promise<Record<string, unknown>> {
  const maxBytes = options.maxBytes ?? MAX_BODY_BYTES;
  // Route handlers read the whole body into memory; cap it up front so an
  // oversized payload cannot exhaust the server before validation runs. The
  // declared content-length catches honest clients; chunked bodies (no
  // content-length header) are counted while streaming.
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new BodyTooLargeError(maxBytes);
  }
  let raw: string;
  if (req.body) {
    // The reader is NOT wrapped in a guard: a transport failure mid-body is a
    // real error and must propagate (safeJsonBody rethrows it), unlike
    // malformed JSON which normalizes to an empty object below.
    const reader = req.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLargeError(maxBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    raw = text;
  } else {
    raw = await req.text();
    // No readable stream to count while streaming (unusual runtimes), so
    // the declared-length check above is the only up-front guard; enforce
    // the same cap on what arrived before parsing continues.
    if (new TextEncoder().encode(raw).length > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Malformed JSON is the caller's mistake, not a transport failure: the
    // route answers 400 through its own validation instead of a 500.
    return {};
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export class BodyTooLargeError extends Error {
  constructor(maxBytes = MAX_BODY_BYTES) {
    super(
      `Request body exceeds the ${maxBytes >= 1_000_000 ? `${Math.round(maxBytes / 1_000_000)} MB` : `${maxBytes} bytes`} limit.`,
    );
    this.name = 'BodyTooLargeError';
  }
}

/** parseJsonBody that maps an oversized body to `null` so routes can 413. */
export async function safeJsonBody(
  req: Request,
  options: { maxBytes?: number } = {},
): Promise<Record<string, unknown> | null> {
  try {
    return await parseJsonBody(req, options);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return null;
    throw error;
  }
}

/**
 * Same-origin guard for mutating requests. Browsers always attach an Origin
 * header to cross-site fetches, so a present-but-mismatched Origin is
 * rejected; absent Origins (curl, tests, server-to-server) pass through.
 */
export function assertSameOrigin(req: Request): Response | null {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const origin = req.headers.get('origin');
  if (!origin) return null;
  let expected: string;
  let urlProtocol = 'http:';
  try {
    const parsed = new URL(req.url);
    expected = parsed.origin;
    urlProtocol = parsed.protocol;
  } catch {
    return null;
  }
  let received: string;
  try {
    received = new URL(origin).origin;
  } catch {
    return apiError('Invalid Origin header.', 403);
  }
  // Next dev rewrites the request URL host to localhost while a browser
  // opened via 127.0.0.1 keeps that Origin. The Host header carries the
  // host the browser actually used (browsers cannot forge it cross-origin),
  // so it is an equally strong expected origin without trusting forwarded
  // headers.
  let hostOrigin: string | null = null;
  const hostHeader = req.headers.get('host');
  if (hostHeader) {
    try {
      hostOrigin = new URL(`${urlProtocol}//${hostHeader}`).origin;
    } catch {
      hostOrigin = null;
    }
  }
  const matches =
    received === expected ||
    received === hostOrigin ||
    // Proxies in front of the app commonly rewrite the host; the forwarded
    // host (if any) is trusted the same way requestOrigin trusts it, and
    // only when the operator opted into proxy trust (FORGE_TRUST_PROXY).
    // Without that opt-in the headers are client-controlled on a direct
    // bind and must not widen the same-origin check.
    (proxiesAreTrusted() &&
      req.headers.get('x-forwarded-host') !== null &&
      (() => {
        try {
          return (
            received ===
            new URL(
              `${req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ?? 'http'}://${req.headers
                .get('x-forwarded-host')
                ?.split(',')[0]
                ?.trim()}`,
            ).origin
          );
        } catch {
          // A malformed forwarded host must yield a 403, not a 500.
          return false;
        }
      })());
  if (!matches) return apiError('Cross-origin request rejected.', 403);
  return null;
}

export function requestOrigin(req: Request): string {
  // Forwarded proto/host are only honored under proxy trust: on a direct
  // bind they are caller-controlled, and an OAuth redirect_uri built from
  // them could be pointed at an attacker-chosen origin.
  const trusted = proxiesAreTrusted();
  const proto = trusted ? req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() : undefined;
  const host =
    (trusted ? req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() : undefined) ??
    req.headers.get('host');
  if (proto && host) return `${proto}://${host}`;
  if (host) {
    const secure = req.url.startsWith('https:') || proto === 'https';
    return `${secure ? 'https' : 'http'}://${host}`;
  }
  return new URL(req.url).origin;
}

export function validate<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown,
): { success: true; data: z.infer<T> } | { success: false; error: string } {
  const result = schema.safeParse(data);
  if (result.success) return { success: true, data: result.data };
  return {
    success: false,
    error: result.error.issues.map((issue) => issue.message).join('; '),
  };
}
