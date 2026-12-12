import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { stripHtml, truncate } from '../utils';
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
      hostname.startsWith('fd'));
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

function isPrivateIpAddress(rawAddress: string): boolean {
  const address = rawAddress.toLowerCase().replace(/^\[|\]$/g, '');
  if (address.startsWith('::ffff:')) return true;
  if (isIP(address) === 4) {
    return (
      /^127\./.test(address) ||
      /^10\./.test(address) ||
      /^192\.168\./.test(address) ||
      /^169\.254\./.test(address) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(address) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address) ||
      address === '0.0.0.0'
    );
  }
  return (
    address === '::' ||
    address === '::1' ||
    address.startsWith('fe') ||
    address.startsWith('fc') ||
    address.startsWith('fd')
  );
}

/**
 * DNS names pass the literal checks in assertPublicUrl while still resolving
 * to private addresses, so resolve here and refuse when any answer is
 * private. A lookup failure is left for fetch to surface on its own. The
 * re-resolution inside fetch remains a narrow rebinding window; checking
 * immediately before the request is what this layer can honestly promise.
 */
async function assertHostResolvesPublic(hostnameRaw: string): Promise<void> {
  const hostname = hostnameRaw.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(hostname) !== 0) return;
  let records: Array<{ address: string }>;
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    return;
  }
  if (records.some((record) => isPrivateIpAddress(record.address))) {
    throw new ToolInputError('Fetching private or local network addresses is not allowed.');
  }
}

function fetchSignal(signal: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal;
}

async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  const tooLarge = () =>
    new ToolInputError(
      `Response is larger than ${Math.round(maxBytes / 1_000_000)} MB and was not read.`,
    );
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw tooLarge();
    return new TextDecoder().decode(buffer);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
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
): Promise<{ html: string; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= 5; hop += 1) {
    assertPublicUrl(current);
    await assertHostResolvesPublic(new URL(current).hostname);
    const response = await fetch(current, {
      redirect: 'manual',
      signal,
      headers: { 'user-agent': 'forge-harness' },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new ToolInputError(`Redirect from ${current} had no Location header.`);
      }
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType && !/(text\/|application\/(xhtml\+xml|json|xml))/.test(contentType)) {
      throw new ToolInputError(`Unsupported content type: ${contentType}`);
    }
    return { html: await readBodyCapped(response, MAX_FETCH_BYTES), finalUrl: current };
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
      if (error instanceof ToolInputError) throw error;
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
      const title = (titleMatch ? stripHtml(titleMatch[1] ?? '').trim() : '') || parsed.data.url;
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
