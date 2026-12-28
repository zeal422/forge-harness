import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { pipeline, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { z } from 'zod';
import { stripHtml, truncate } from '../utils';
import { isBlockedIpv6Literal, isPrivateIpAddress } from './ip-validation';
import {
  ToolInputError,
  text,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types';

const SEARCH_ENDPOINT = 'https://api.z.ai/api/paas/v4/web_search';
const MAX_FETCH_BYTES = 2_000_000;
const FETCH_TIMEOUT_MS = 15_000;

const searchSchema = z.object({
  query: z.string().min(1),
  maxResults: z.number().int().min(1).max(20).optional(),
});

const fetchSchema = z.object({
  url: z.string().url(),
});

export function assertPublicUrl(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolInputError('Only http and https URLs are supported.');
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  // Decimal or octal spellings of IPv4 addresses ("2130706433", "0177.0.0.1")
  // resolve to loopback even though the literal text looks harmless.
  const numericHost = /^\d+$/.test(hostname) || /^0\d+(\.\d+)*$/.test(hostname);
  // DNS names can never contain ":". A hostname with one is an IPv6 literal.
  // (Checking the literal directly avoids false positives like "fda.gov".)
  const ipv6Local =
    hostname.includes(':') &&
    (hostname === '::' ||
      hostname === '::1' ||
      hostname.startsWith('::ffff:') ||
      hostname.startsWith('fe') ||
      hostname.startsWith('fc') ||
      hostname.startsWith('fd') ||
      isBlockedIpv6Literal(hostname));
  const blocked =
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.includes('%') ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname === 'metadata.google.internal' ||
    numericHost ||
    ipv6Local ||
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^169\.254\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(hostname);
  if (blocked) {
    throw new ToolInputError('Fetching private or local network addresses is not allowed.');
  }
}

export interface PinnedFetchResponse {
  status: number;
  headers: Headers;
  body: AsyncIterable<Uint8Array>;
  /** Destroys the underlying response without iterating its body. */
  cancel: () => void;
}

export type PinnedTransport = (
  url: URL,
  records: LookupAddress[],
  signal: AbortSignal,
) => Promise<PinnedFetchResponse>;

/**
 * Resolves a hostname and refuses when resolution fails or any answer is
 * private. The returned records are the only addresses the transport may
 * dial: pinning matters because a second unrestricted lookup at connect
 * time is a DNS rebinding window between validation and connection. IP
 * literals need no resolution and return no records; assertPublicUrl has
 * already refused private literals on every hop.
 */
export async function resolvePublicAddresses(
  hostnameRaw: string,
  options?: { allowPrivate?: boolean },
): Promise<LookupAddress[]> {
  const hostname = hostnameRaw.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(hostname) !== 0) {
    return [];
  }
  let records: LookupAddress[];
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new ToolInputError(`Could not resolve ${hostname} to a public address.`);
  }
  if (records.length === 0) {
    throw new ToolInputError(`Could not resolve ${hostname} to a public address.`);
  }
  if (!options?.allowPrivate && records.some((record) => isPrivateIpAddress(record.address))) {
    throw new ToolInputError('Fetching private or local network addresses is not allowed.');
  }
  return records;
}

/**
 * Lookup that answers only validated records, ignoring fresh DNS.
 * Honors the dns contract: `{ all: true }` callers (Node's connector
 * uses it for happy eyeballs) get every validated record, filtered to
 * the requested family when one is supplied, so connect can fall back
 * to a later validated address; scalar callers get the first record.
 * Every record here was already refused upstream when private.
 */
export function pinnedLookup(records: LookupAddress[]): LookupFunction {
  const first = records[0]!;
  return (_hostname, options, callback) => {
    if (options.all) {
      const wanted =
        options.family === 4 || options.family === 'IPv4'
          ? 4
          : options.family === 6 || options.family === 'IPv6'
            ? 6
            : undefined;
      const filtered = wanted ? records.filter((record) => record.family === wanted) : records;
      (callback as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(
        null,
        filtered.length > 0 ? filtered : records,
      );
      return;
    }
    (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      first.address,
      first.family,
    );
  };
}

/**
 * Decodes a response body per its Content-Encoding. node:http does not
 * decompress, unlike fetch, so gzip, deflate, and Brotli bodies must be
 * decoded here; the size cap downstream then applies to decoded bytes.
 * Content-Encoding lists codings in application order, so decoding applies
 * every recognized coding in reverse order ("gzip, br" was gzipped first,
 * then Brotli compressed). Identity and unrecognized codings pass through.
 * The pipeline destroys every transform and the source together. Recognized
 * layers are capped (3) before any transform is allocated, so a hostile
 * header fails fast instead of allocating one transform per token.
 */
export const MAX_CONTENT_ENCODING_LAYERS = 3;
export function decodeBody(
  res: IncomingMessage,
  encoding: string | null,
): AsyncIterable<Uint8Array> & { destroy?: () => void } {
  if (!encoding) return res;
  const tokens = encoding
    .toLowerCase()
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  let recognized = 0;
  for (const token of tokens) {
    if (token === 'gzip' || token === 'x-gzip' || token === 'deflate' || token === 'br') {
      recognized += 1;
    }
  }
  if (recognized > MAX_CONTENT_ENCODING_LAYERS) {
    const layerError = () =>
      new Error(`Too many Content-Encoding layers (limit ${MAX_CONTENT_ENCODING_LAYERS}).`);
    const failing = new Transform({
      transform(_chunk, _encoding, callback) {
        callback(layerError());
      },
      // An empty body never reaches transform, so flush must fail too.
      flush(callback) {
        callback(layerError());
      },
    });
    return pipeline(res, failing, () => undefined) as unknown as AsyncIterable<Uint8Array> & {
      destroy?: () => void;
    };
  }
  const transforms: Transform[] = [];
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token === 'gzip' || token === 'x-gzip') transforms.push(createGunzip());
    else if (token === 'deflate') transforms.push(createInflate());
    else if (token === 'br') transforms.push(createBrotliDecompress());
  }
  if (transforms.length === 0) return res;
  return pipeline(
    res,
    ...(transforms as [Transform, ...Transform[]]),
    () => undefined,
  ) as unknown as AsyncIterable<Uint8Array> & { destroy?: () => void };
}

/**
 * GETs a URL through node:http(s), dialing only the validated records via a
 * pinned lookup. The real hostname still drives the Host header and TLS
 * server name, so certificates validate against the name that was asked for.
 */
function pinnedHttpTransport(
  url: URL,
  records: LookupAddress[],
  signal: AbortSignal,
): Promise<PinnedFetchResponse> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { 'user-agent': 'forge-harness' },
        signal,
        ...(records.length > 0 ? { lookup: pinnedLookup(records) } : {}),
      },
      (res) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) {
            headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
        }
        const body = decodeBody(res, headers.get('content-encoding'));
        resolve({
          status: res.statusCode ?? 0,
          headers,
          body,
          cancel: () => {
            body.destroy?.();
            res.destroy();
          },
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function fetchSignal(signal: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal;
}

async function readBodyCapped(body: AsyncIterable<Uint8Array>, maxBytes: number): Promise<string> {
  const tooLarge = () =>
    new ToolInputError(
      `Response is larger than ${Math.round(maxBytes / 1_000_000)} MB and was not read.`,
    );
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Throwing out of the loop returns the iterator, which destroys the
  // underlying response stream instead of draining an oversized body.
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function fetchPublicPage(
  url: string,
  signal: AbortSignal,
  transport: PinnedTransport = pinnedHttpTransport,
): Promise<{ html: string; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= 5; hop += 1) {
    assertPublicUrl(current);
    const parsed = new URL(current);
    // Every hop, redirects included, resolves and pins fresh records.
    const records = await resolvePublicAddresses(parsed.hostname);
    const response = await transport(parsed, records, signal);
    if (response.status >= 300 && response.status < 400) {
      // Destroy the redirect response outright instead of iterating its
      // body just to abandon it; the next hop gets a fresh connection.
      response.cancel();
      const location = response.headers.get('location');
      if (!location) {
        throw new ToolInputError(`Redirect from ${current} had no Location header.`);
      }
      current = new URL(location, current).href;
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    const mediaType = (contentType.split(';')[0] as string).trim().toLowerCase();
    const supportedMediaType =
      (mediaType.startsWith('text/') && mediaType.length > 'text/'.length) ||
      mediaType === 'application/xhtml+xml' ||
      mediaType === 'application/json' ||
      mediaType === 'application/json-patch+json' ||
      mediaType === 'application/xml' ||
      mediaType === 'application/xml-dtd';
    if (contentType && !supportedMediaType) {
      response.cancel();
      throw new ToolInputError(`Unsupported content type: ${contentType}`);
    }
    return { html: await readBodyCapped(response.body, MAX_FETCH_BYTES), finalUrl: current };
  }
  throw new ToolInputError('Too many redirects.');
}

function resolveSearchApiKey(ctx: ToolContext): string | undefined {
  const fromEnv = process.env.ZAI_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const stored = ctx.store?.getProviderCredential('zai');
  return stored?.kind === 'api-key' ? stored.apiKey : undefined;
}

export const webSearchTool: ToolDefinition = {
  name: 'web_search',
  label: 'Web search',
  description:
    'Search the web for up-to-date documentation, APIs, error messages and solutions. Returns titles, URLs and snippets.',
  risk: 'network',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query.' },
      maxResults: { type: 'number', description: 'Maximum results (default 5, max 20).' },
    },
    required: ['query'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = searchSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const apiKey = resolveSearchApiKey(ctx);
    if (!apiKey) {
      throw new ToolInputError(
        'Web search needs a Z.AI API key. Add one for the Z.AI provider in Providers or set ZAI_API_KEY.',
      );
    }
    try {
      const response = await fetch(SEARCH_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          search_engine: 'search-prime',
          search_query: parsed.data.query,
          count: parsed.data.maxResults ?? 5,
        }),
        signal: fetchSignal(ctx.signal),
      });
      const payload = (await response.json().catch(() => null)) as {
        search_result?: Array<{ title?: string; link?: string; content?: string }>;
        message?: string;
      } | null;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}${payload?.message ? `: ${payload.message}` : ''}`);
      }
      const rawItems = Array.isArray(payload?.search_result) ? payload.search_result : [];
      const items = rawItems
        .map((item) => ({
          name: item.title || item.link || '',
          url: item.link ?? '',
          snippet: item.content ?? '',
        }))
        .filter((item) => item.url);
      const body = items
        .map((item, index) =>
          `${index + 1}. ${item.name}\n   ${item.url}\n   ${item.snippet}`.trim(),
        )
        .join('\n\n');
      return text(truncate(body || 'No results found.', 16_000), {
        query: parsed.data.query,
        results: items,
      });
    } catch (error) {
      throw new ToolInputError(
        `Web search failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
};

export const fetchUrlTool: ToolDefinition = {
  name: 'fetch_url',
  label: 'Fetch URL',
  description:
    'Fetch a public web page and return its readable text content. Use it to read documentation or issues linked from search results.',
  risk: 'network',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The public http(s) URL to fetch.' },
    },
    required: ['url'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = fetchSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    assertPublicUrl(parsed.data.url);
    try {
      const { html } = await fetchPublicPage(parsed.data.url, fetchSignal(ctx.signal));
      const readable = stripHtml(html);
      if (!readable.trim()) {
        throw new ToolInputError('The page returned no readable content.');
      }
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const titleText = titleMatch?.[1];
      const title = (titleText ? stripHtml(titleText).trim() : '') || parsed.data.url;
      return text(truncate(`# ${title}\nSource: ${parsed.data.url}\n\n${readable}`, 24_000), {
        url: parsed.data.url,
        title,
        chars: readable.length,
      });
    } catch (error) {
      if (error instanceof ToolInputError) throw error;
      throw new ToolInputError(
        `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
};
