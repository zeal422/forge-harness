import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertPublicUrl,
  fetchUrlTool,
  MAX_CONTENT_ENCODING_LAYERS,
  pinnedLookup,
  webSearchTool,
} from '@/lib/tools/web';
import { isBlockedIpv6Literal, isPrivateIpAddress } from '@/lib/tools/ip-validation';
import { ToolInputError } from '@/lib/tools/types';
import type { ToolContext } from '@/lib/tools/types';

const lookupMock = vi.hoisted(() => vi.fn());

vi.mock('node:dns/promises', () => ({ lookup: lookupMock }));

const httpRequestMock = vi.hoisted(() => vi.fn());
const httpsRequestMock = vi.hoisted(() => vi.fn());

vi.mock('node:http', () => ({ request: httpRequestMock }));
vi.mock('node:https', () => ({ request: httpsRequestMock }));

const fetchMock = vi.fn();

const ctx: ToolContext = {
  sessionId: 'test',
  callId: 'call',
  toolCallInstanceId: 'call',
  workspace: '/tmp',
  dataDir: '/tmp',
  signal: new AbortController().signal,
  todos: [],
  emit: () => undefined,
  setTodos: () => undefined,
  askUser: async () => '',
};

function searchResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface CannedResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
  rawBody?: Buffer;
  error?: unknown;
}

const responseQueue: CannedResponse[] = [];
const requestOptionsSeen: Array<Record<string, unknown>> = [];
const fakeResponses: Readable[] = [];

function queuePage(
  body: string,
  status = 200,
  headers: Record<string, string | string[]> = { 'content-type': 'text/html; charset=utf-8' },
): void {
  responseQueue.push({ status, headers, body });
}

function queueTransportError(error: unknown): void {
  responseQueue.push({ status: 0, headers: {}, body: '', error });
}

// fetch_url dials through node:http(s) with a pinned lookup, so the fake
// transport sits at that layer and records the options it was asked for.
function installFakeHttpTransport(): void {
  const handler = (options: unknown, callback: (res: unknown) => void) => {
    requestOptionsSeen.push(options as Record<string, unknown>);
    const canned: CannedResponse = responseQueue.shift() ?? {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<html><body><p>default page</p></body></html>',
    };
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    req.end = () => {
      if (canned.error !== undefined) {
        req.emit('error', canned.error);
        return;
      }
      const raw: Readable = Readable.from(
        canned.rawBody ? [canned.rawBody] : canned.body ? [Buffer.from(canned.body)] : [],
      );
      const res = raw as unknown as {
        statusCode: number;
        headers: Record<string, string | string[]>;
      };
      res.statusCode = canned.status;
      res.headers = canned.headers;
      fakeResponses.push(raw);
      callback(res);
    };
    return req;
  };
  httpRequestMock.mockImplementation(handler as never);
  httpsRequestMock.mockImplementation(handler as never);
}

function expectNoFetchTransportCall(): void {
  expect(httpsRequestMock).not.toHaveBeenCalled();
  expect(httpRequestMock).not.toHaveBeenCalled();
}

function lookupAnswer(
  options: Record<string, unknown>,
  hostname: string,
): [unknown, string, number] {
  const lookup = options.lookup as (
    host: string,
    opts: unknown,
    cb: (err: unknown, address: string, family: number) => void,
  ) => void;
  let answer: [unknown, string, number] | undefined;
  lookup(hostname, {}, (err, address, family) => {
    answer = [err, address, family];
  });
  return answer!;
}

beforeEach(() => {
  fetchMock.mockReset();
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  httpRequestMock.mockReset();
  httpsRequestMock.mockReset();
  responseQueue.length = 0;
  requestOptionsSeen.length = 0;
  fakeResponses.length = 0;
  installFakeHttpTransport();
  vi.stubGlobal('fetch', fetchMock);
  delete process.env.ZAI_API_KEY;
  delete process.env.ZHIPUAI_API_KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ZAI_API_KEY;
  delete process.env.ZHIPUAI_API_KEY;
});

describe('web_search', () => {
  it('requires a Z.AI API key before calling the search endpoint', async () => {
    await expect(webSearchTool.execute({ query: 'testing' }, ctx)).rejects.toThrow(/Z.AI API key/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('formats results and passes the limit and key to the endpoint', async () => {
    process.env.ZAI_API_KEY = 'test-zai-key';
    fetchMock.mockResolvedValueOnce(
      searchResponse({
        search_result: [{ title: 'Example', link: 'https://example.com', content: 'A snippet' }],
      }),
    );
    const result = await webSearchTool.execute({ query: 'testing', maxResults: 3 }, ctx);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.z.ai/api/paas/v4/web_search');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-zai-key');
    expect(JSON.parse(String(init.body))).toEqual({
      search_engine: 'search-prime',
      search_query: 'testing',
      count: 3,
    });
    expect(result.output).toContain('Example');
    expect(result.output).toContain('https://example.com');
    expect(result.output).toContain('A snippet');
    expect(result.data).toMatchObject({
      results: [{ name: 'Example', url: 'https://example.com', snippet: 'A snippet' }],
    });
  });

  it('defaults to five results and reports no results for malformed payloads', async () => {
    process.env.ZAI_API_KEY = 'test-zai-key';
    fetchMock.mockResolvedValueOnce(searchResponse({ search_result: 'not-a-list' }));
    const result = await webSearchTool.execute({ query: 'testing' }, ctx);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toMatchObject({ count: 5 });
    expect(result.output).toBe('No results found.');
  });

  it('turns endpoint failures into tool errors', async () => {
    process.env.ZAI_API_KEY = 'test-zai-key';
    fetchMock.mockResolvedValueOnce(searchResponse({ code: 403, message: 'forbidden' }, 403));
    await expect(webSearchTool.execute({ query: 'x' }, ctx)).rejects.toThrow(
      /Web search failed: HTTP 403: forbidden/,
    );
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    await expect(webSearchTool.execute({ query: 'x' }, ctx)).rejects.toBeInstanceOf(ToolInputError);
  });

  it('renders results without snippets, names and titles', async () => {
    process.env.ZAI_API_KEY = 'test-zai-key';
    fetchMock.mockResolvedValueOnce(
      searchResponse({ search_result: [{ title: 'Bare', link: 'https://example.com/bare' }] }),
    );
    const result = await webSearchTool.execute({ query: 'bare' }, ctx);
    expect(result.output).toContain('Bare');
    expect(result.output).toContain('https://example.com/bare');
    fetchMock.mockResolvedValueOnce(
      searchResponse({ search_result: [{ link: 'https://example.com/no-name' }] }),
    );
    const unnamed = await webSearchTool.execute({ query: 'unnamed' }, ctx);
    expect(unnamed.output).toContain('https://example.com/no-name');
  });

  it('rejects invalid search arguments and non-Error fetch rejections', async () => {
    await expect(webSearchTool.execute({ query: 123 } as never, ctx)).rejects.toThrow(
      ToolInputError,
    );
    process.env.ZAI_API_KEY = 'test-zai-key';
    fetchMock.mockRejectedValueOnce('plain provider failure');
    await expect(webSearchTool.execute({ query: 'x' }, ctx)).rejects.toThrow(
      /Web search failed: plain provider failure/,
    );
  });

  it('uses a stored Z.AI credential when no env key is set', async () => {
    const storedCtx: ToolContext = {
      ...ctx,
      store: {
        getProviderCredential: () => ({ kind: 'api-key', apiKey: 'stored-key-123' }),
      } as unknown as NonNullable<ToolContext['store']>,
    };
    fetchMock.mockResolvedValueOnce(searchResponse({ search_result: [] }));
    await webSearchTool.execute({ query: 'stored' }, storedCtx);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer stored-key-123');
  });

  it('reports no results for invalid JSON and link-less items', async () => {
    process.env.ZAI_API_KEY = 'test-zai-key';
    fetchMock.mockResolvedValueOnce(
      new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    await expect(webSearchTool.execute({ query: 'x' }, ctx)).resolves.toMatchObject({
      output: 'No results found.',
    });
    fetchMock.mockResolvedValueOnce(searchResponse({ search_result: [{ title: 'No link' }] }));
    await expect(webSearchTool.execute({ query: 'x' }, ctx)).resolves.toMatchObject({
      output: 'No results found.',
    });
  });
});

describe('fetch_url', () => {
  it('strips HTML to readable text with a title', async () => {
    queuePage(
      '<html><head><title>Doc</title></head><script>bad()</script><style>x</style><h1>Doc</h1><p>Hello &amp; bye</p></html>',
    );
    const result = await fetchUrlTool.execute({ url: 'https://example.com' }, ctx);
    expect(result.output).toContain('# Doc');
    expect(result.output).toContain('Hello & bye');
    expect(result.output).not.toContain('bad()');
    // The connection must be pinned to the validated public record.
    expect(lookupAnswer(requestOptionsSeen[0]!, 'example.com')).toEqual([null, '93.184.216.34', 4]);
  });

  it('rejects malformed urls and unreadable pages', async () => {
    await expect(fetchUrlTool.execute({ url: 'not-a-url' }, ctx)).rejects.toThrow(ToolInputError);
    queuePage('<html><body><script>only()</script></body></html>');
    await expect(fetchUrlTool.execute({ url: 'https://example.com/empty' }, ctx)).rejects.toThrow(
      /no readable content/,
    );
    queueTransportError(new Error('socket hung up'));
    await expect(fetchUrlTool.execute({ url: 'https://example.com/fail' }, ctx)).rejects.toThrow(
      /Fetch failed: socket hung up/,
    );
  });

  it('follows a public redirect and reads the final page', async () => {
    queuePage('redirect-body-never-read', 302, { location: 'https://example.com/final' });
    queuePage('<html><head><title>Final</title></head><body><p>landed</p></body></html>');
    const result = await fetchUrlTool.execute({ url: 'https://example.com/start' }, ctx);
    expect(result.output).toContain('# Final');
    expect(result.output).toContain('landed');
    expect(httpsRequestMock).toHaveBeenCalledTimes(2);
    // The redirect response is destroyed outright, never iterated.
    expect(fakeResponses[0]?.destroyed).toBe(true);
  });

  it('refuses redirects into private addresses', async () => {
    queuePage('', 302, { location: 'http://127.0.0.1/admin' });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/start' }, ctx)).rejects.toThrow(
      /private or local/,
    );
  });

  it('refuses redirects whose host resolves to a private address', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    queuePage('', 302, { location: 'https://evil.example/final' });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/start' }, ctx)).rejects.toThrow(
      /private or local/,
    );
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
  });

  it('refuses hostnames that resolve to private addresses', async () => {
    lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    await expect(fetchUrlTool.execute({ url: 'https://evil.example/' }, ctx)).rejects.toThrow(
      /private or local/,
    );
    expectNoFetchTransportCall();
  });

  it('rejects unsupported content types', async () => {
    queuePage('binary', 200, { 'content-type': 'application/octet-stream' });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/file' }, ctx)).rejects.toThrow(
      /Unsupported content type/,
    );
  });

  it('accepts mixed-case and parameterized supported content types', async () => {
    for (const contentType of [
      'TEXT/HTML',
      'Application/JSON',
      'Text/Plain; charset=utf-8',
      'Application/JSON-Patch+JSON',
      'application/json-patch+json',
      'application/xml-dtd',
      'text/event-stream',
    ]) {
      queuePage('<html><body><p>typed</p></body></html>', 200, { 'content-type': contentType });
      const result = await fetchUrlTool.execute({ url: 'https://example.com/typed' }, ctx);
      expect(result.output, contentType).toContain('typed');
    }
  });

  it('rejects content types that only mention a supported type mid-string', async () => {
    for (const contentType of [
      'x-text/html',
      'application/octet-stream; note=text/html',
      'application/jsonp',
      'application/xmlfoo',
      'application/xhtml+xmlbad',
    ]) {
      queuePage('<html><body><p>typed</p></body></html>', 200, { 'content-type': contentType });
      await expect(
        fetchUrlTool.execute({ url: 'https://example.com/typed' }, ctx),
        contentType,
      ).rejects.toThrow(/Unsupported content type/);
    }
  });

  it('cancels the response when rejecting an unsupported content type', async () => {
    queuePage('binary', 200, { 'content-type': 'application/octet-stream' });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/file' }, ctx)).rejects.toThrow(
      /Unsupported content type/,
    );
    expect(fakeResponses[0]!.destroyed).toBe(true);
  });

  it('refuses when DNS lookup fails because no validated address exists', async () => {
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
    await expect(fetchUrlTool.execute({ url: 'https://no-dns.example/' }, ctx)).rejects.toThrow(
      /Could not resolve/,
    );
    expectNoFetchTransportCall();
  });

  it('fetches public IP literals without DNS pinning', async () => {
    queuePage('<html><body><p>literal</p></body></html>', 200, { 'content-type': ['text/html'] });
    const result = await fetchUrlTool.execute({ url: 'http://8.8.8.8:8080/' }, ctx);
    expect(result.output).toContain('literal');
    expect(httpRequestMock).toHaveBeenCalledTimes(1);
    expect(httpsRequestMock).not.toHaveBeenCalled();
    expect(requestOptionsSeen[0]).toMatchObject({ port: 8080 });
    expect(requestOptionsSeen[0]?.lookup).toBeUndefined();
  });

  it('refuses when DNS returns no addresses', async () => {
    lookupMock.mockResolvedValue([]);
    await expect(fetchUrlTool.execute({ url: 'https://no-host.example/' }, ctx)).rejects.toThrow(
      /Could not resolve/,
    );
    expectNoFetchTransportCall();
  });

  it('surfaces HTTP error statuses', async () => {
    queuePage('nope', 500);
    await expect(fetchUrlTool.execute({ url: 'https://example.com/broken' }, ctx)).rejects.toThrow(
      /Fetch failed: HTTP 500/,
    );
  });

  it('pins scalar lookups to the first validated record and all-lookups to every record', () => {
    const callback = vi.fn();
    const lookup = pinnedLookup([{ address: '93.184.216.34', family: 4 }]) as unknown as (
      host: string,
      opts: unknown,
      cb: unknown,
    ) => void;
    lookup('example.com', {}, callback);
    expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    const allCallback = vi.fn();
    lookup('example.com', { all: true }, allCallback);
    expect(allCallback).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);
  });

  it('returns every validated record for all-lookups, filtered by family', () => {
    const records = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      { address: '93.184.216.35', family: 4 },
    ];
    const lookup = pinnedLookup(records) as unknown as (
      host: string,
      opts: unknown,
      cb: unknown,
    ) => void;
    const allCallback = vi.fn();
    lookup('example.com', { all: true }, allCallback);
    expect(allCallback).toHaveBeenCalledWith(null, records);
    const v6Callback = vi.fn();
    lookup('example.com', { all: true, family: 6 }, v6Callback);
    expect(v6Callback).toHaveBeenCalledWith(null, [records[1]]);
    const v4Callback = vi.fn();
    lookup('example.com', { all: true, family: 'IPv4' }, v4Callback);
    expect(v4Callback).toHaveBeenCalledWith(null, [records[0], records[2]]);
    const scalarCallback = vi.fn();
    lookup('example.com', {}, scalarCallback);
    expect(scalarCallback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    // A family filter matching nothing falls back to every validated
    // record rather than answering an empty address list.
    const v4Only = pinnedLookup([records[0]!, records[2]!]) as unknown as (
      host: string,
      opts: unknown,
      cb: unknown,
    ) => void;
    const fallbackCallback = vi.fn();
    v4Only('example.com', { all: true, family: 6 }, fallbackCallback);
    expect(fallbackCallback).toHaveBeenCalledWith(null, [records[0], records[2]]);
  });

  it('decodes gzip, deflate, and brotli bodies with the cap on decoded bytes', async () => {
    const html = '<html><body><p>decoded text</p></body></html>';
    const cases = [
      ['gzip', gzipSync(html)],
      ['x-gzip', gzipSync(html)],
      ['deflate', deflateSync(html)],
      ['br', brotliCompressSync(html)],
      ['identity', Buffer.from(html)],
      // Codings apply in list order, so decode in reverse: "gzip, br"
      // is html -> gzip -> br on the wire.
      ['gzip, br', brotliCompressSync(gzipSync(html))],
      ['br, gzip', gzipSync(brotliCompressSync(html))],
      ['gzip, gzip', gzipSync(gzipSync(html))],
      ['identity, gzip', gzipSync(html)],
      ['gzip, identity', gzipSync(html)],
    ] as const;
    for (const [encoding, rawBody] of cases) {
      responseQueue.push({
        status: 200,
        headers: { 'content-type': 'text/html', 'content-encoding': encoding },
        body: '',
        rawBody,
      });
      const result = await fetchUrlTool.execute({ url: 'https://example.com/encoded' }, ctx);
      expect(result.output).toContain('decoded text');
    }
    responseQueue.push({
      status: 200,
      headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
      body: '',
      rawBody: gzipSync('x'.repeat(2_000_001)),
    });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/big' }, ctx)).rejects.toThrow(
      /larger than 2 MB/,
    );
    // The cap applies after every layer decodes, not to wire bytes or
    // a partially decoded body.
    responseQueue.push({
      status: 200,
      headers: { 'content-type': 'text/html', 'content-encoding': 'gzip, br' },
      body: '',
      rawBody: brotliCompressSync(gzipSync('x'.repeat(2_000_001))),
    });
    await expect(
      fetchUrlTool.execute({ url: 'https://example.com/big-multi' }, ctx),
    ).rejects.toThrow(/larger than 2 MB/);
  });

  it('caps recognized Content-Encoding layers at the fixed limit', async () => {
    const html = '<html><body><p>layered text</p></body></html>';
    // Invariant over layer counts: bodies decode exactly up to the cap
    // and fail decode above it, whatever the token count on the wire.
    for (let layers = 0; layers <= MAX_CONTENT_ENCODING_LAYERS + 2; layers += 1) {
      let rawBody = Buffer.from(html);
      for (let index = 0; index < layers; index += 1) rawBody = gzipSync(rawBody);
      responseQueue.push({
        status: 200,
        headers: {
          'content-type': 'text/html',
          'content-encoding': Array.from({ length: layers }, () => 'gzip').join(', '),
        },
        body: '',
        rawBody,
      });
      const run = fetchUrlTool.execute({ url: 'https://example.com/layers' }, ctx);
      if (layers <= MAX_CONTENT_ENCODING_LAYERS) {
        expect((await run).output).toContain('layered text');
      } else {
        await expect(run).rejects.toThrow(/Too many Content-Encoding layers/);
      }
    }
    // A hostile header with hundreds of tokens fails without decoding.
    responseQueue.push({
      status: 200,
      headers: {
        'content-type': 'text/html',
        'content-encoding': Array.from({ length: 1000 }, () => 'gzip').join(', '),
      },
      body: '',
      rawBody: gzipSync(html),
    });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/hostile' }, ctx)).rejects.toThrow(
      /Too many Content-Encoding layers/,
    );
    // An empty body still fails decode: the cap is enforced on the
    // header alone, not only when a chunk arrives. No rawBody here, so
    // the fake transport really emits zero chunks.
    responseQueue.push({
      status: 200,
      headers: {
        'content-type': 'text/html',
        'content-encoding': 'gzip, gzip, gzip, gzip',
      },
      body: '',
    });
    await expect(
      fetchUrlTool.execute({ url: 'https://example.com/empty-layers' }, ctx),
    ).rejects.toThrow(/Too many Content-Encoding layers/);
    // Unrecognized tokens do not consume the recognized-layer budget.
    responseQueue.push({
      status: 200,
      headers: {
        'content-type': 'text/html',
        'content-encoding': 'identity, identity, gzip, identity, gzip, identity, gzip',
      },
      body: '',
      rawBody: gzipSync(gzipSync(gzipSync(html))),
    });
    expect(
      (await fetchUrlTool.execute({ url: 'https://example.com/mixed' }, ctx)).output,
    ).toContain('layered text');
  });

  it('refuses every private DNS answer range', async () => {
    for (const address of [
      '172.16.0.9',
      '100.64.0.9',
      '169.254.0.9',
      '192.168.0.9',
      '127.0.0.9',
      '::1',
      'fe80::1',
      'fd00::1',
    ]) {
      lookupMock.mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }]);
      httpsRequestMock.mockClear();
      httpRequestMock.mockClear();
      await expect(fetchUrlTool.execute({ url: 'https://evil.example/' }, ctx)).rejects.toThrow(
        /private or local/,
      );
      expectNoFetchTransportCall();
    }
  });

  it('rejects redirects without a location and redirect loops', async () => {
    queuePage('', 302, {});
    await expect(fetchUrlTool.execute({ url: 'https://example.com/start' }, ctx)).rejects.toThrow(
      /no Location header/,
    );
    for (let i = 0; i < 6; i += 1) {
      queuePage('', 302, { location: 'https://example.com/loop' });
    }
    await expect(fetchUrlTool.execute({ url: 'https://example.com/loop' }, ctx)).rejects.toThrow(
      /Too many redirects/,
    );
  });

  it('rejects oversized and empty bodies', async () => {
    queuePage('x'.repeat(2_000_001));
    await expect(fetchUrlTool.execute({ url: 'https://example.com/big' }, ctx)).rejects.toThrow(
      /larger than 2 MB/,
    );
    queuePage('', 200, { 'content-type': 'text/html' });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/empty' }, ctx)).rejects.toThrow(
      /no readable content/,
    );
  });

  it('rejects schema failures and non-Error transport failures', async () => {
    await expect(fetchUrlTool.execute({ url: 123 } as never, ctx)).rejects.toThrow(ToolInputError);
    queueTransportError('plain fetch failure');
    await expect(fetchUrlTool.execute({ url: 'https://example.com/boom' }, ctx)).rejects.toThrow(
      /Fetch failed: plain fetch failure/,
    );
  });

  it('blocks private and local addresses', () => {
    expect(() => assertPublicUrl('http://localhost:3000')).toThrow(/private or local/);
    expect(() => assertPublicUrl('http://169.254.169.254/latest')).toThrow(/private or local/);
    expect(() => assertPublicUrl('http://192.168.1.2/admin')).toThrow(/private or local/);
    expect(() => assertPublicUrl('ftp://example.com')).toThrow(/http and https/);
    expect(() => assertPublicUrl('http://172.20.1.2/internal')).toThrow(/private or local/);
    expect(() => assertPublicUrl('http://[::1]:3000/x')).toThrow(/private or local/);
    expect(() => assertPublicUrl('http://10.0.0.1/x')).toThrow(/private or local/);
    expect(() => assertPublicUrl('https://example.com')).not.toThrow();
    expect(() => assertPublicUrl('http://service.internal/')).toThrow(/private or local/);
    expect(() => assertPublicUrl('https://8.8.8.8/')).not.toThrow();
    expect(() => assertPublicUrl('http://[2606:4700:4700::1111]/')).not.toThrow();
  });

  it('blocks IPv6 local, mapped and unique-local forms', () => {
    // The guard strips brackets, so these exercise the ::, ::ffff:, fe, fc and
    // fd prefix arms that a literal-IPv6 SSRF bypass would otherwise slip past.
    for (const url of [
      'http://[::]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      // IPv4-compatible forms embedding a private address in the last 32 bits.
      'http://[::7f00:1]/',
      'http://[::127.0.0.1]/',
      'http://[::a9fe:1]/',
      // NAT64 translation prefixes, well-known and local-use.
      'http://[64:ff9b::7f00:1]/',
      'http://[64:ff9b::a9fe:1]/',
      'http://[64:ff9b:1::10.0.0.1]/',
    ]) {
      expect(() => assertPublicUrl(url)).toThrow(/private or local/);
    }
    // A public embedded address in compatible form stays allowed.
    expect(() => assertPublicUrl('http://[::808:808]/')).not.toThrow();
    // Public well-known NAT64 destinations stay allowed (DNS64 networks),
    // while private embedded addresses in the same prefix stay blocked above.
    expect(() => assertPublicUrl('http://[64:ff9b::808:808]/')).not.toThrow();
  });

  it('classifies expanded and malformed IPv6 forms by their embedded address', () => {
    expect(isBlockedIpv6Literal('0:0:0:0:0:0:7f00:1')).toBe(true);
    expect(isBlockedIpv6Literal('64:ff9b:0:0:0:0:7f00:1')).toBe(true);
    expect(isBlockedIpv6Literal('2606:4700:4700:0:0:0:0:1111')).toBe(false);
    expect(isBlockedIpv6Literal('1::2::3')).toBe(false);
    expect(isBlockedIpv6Literal('1:2:3:4:5:6:7:8:9')).toBe(false);
    expect(isBlockedIpv6Literal('12345::1')).toBe(false);
    expect(isBlockedIpv6Literal('::999.1.1.1')).toBe(false);
    expect(isPrivateIpAddress('::7f00:1')).toBe(true);
    expect(isPrivateIpAddress('64:ff9b::a9fe:1')).toBe(true);
    expect(isPrivateIpAddress('2606:4700:4700::1111')).toBe(false);
    // Dotted tails after a `::` compression keep the compression intact.
    expect(isBlockedIpv6Literal('::127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('64:ff9b::127.0.0.1')).toBe(true);
    expect(isBlockedIpv6Literal('64:ff9b::8.8.8.8')).toBe(false);
    expect(isPrivateIpAddress('::ffff:127.0.0.1')).toBe(true);
  });
});

describe('fetch_url fallback arms', () => {
  it('refuses a DNS answer in IPv4-mapped IPv6 form', async () => {
    lookupMock.mockResolvedValue([{ address: '::ffff:127.0.0.1', family: 6 }]);
    await expect(fetchUrlTool.execute({ url: 'https://example.com/' }, ctx)).rejects.toThrow(
      /private or local/,
    );
  });

  it('skips undefined header values from the transport', async () => {
    queuePage('<html><body><p>kept</p></body></html>', 200, {
      'content-type': 'text/html',
      'x-weird': undefined as never,
    });
    const result = await fetchUrlTool.execute({ url: 'https://example.com/' }, ctx);
    expect(result.output).toContain('kept');
  });

  it('treats a missing status code as status 0', async () => {
    responseQueue.push({
      status: undefined as never,
      headers: { 'content-type': 'text/html' },
      body: '<html><body><p>x</p></body></html>',
    });
    await expect(fetchUrlTool.execute({ url: 'https://example.com/' }, ctx)).rejects.toThrow(
      /HTTP 0/,
    );
  });

  it('reads a page with no content-type header', async () => {
    queuePage('<html><body><p>bare</p></body></html>', 200, {});
    const result = await fetchUrlTool.execute({ url: 'https://example.com/' }, ctx);
    expect(result.output).toContain('bare');
  });

  it('falls back to the URL when the title is empty', async () => {
    queuePage('<html><head><title></title></head><body><p>body text</p></body></html>');
    const result = await fetchUrlTool.execute({ url: 'https://example.com/page' }, ctx);
    expect(result.output).toContain('# https://example.com/page');
  });

  it('uses only the user signal when AbortSignal.any is unavailable', async () => {
    queuePage('<html><body><p>no any</p></body></html>');
    const originalAny = AbortSignal.any;
    try {
      delete (AbortSignal as { any?: unknown }).any;
      const result = await fetchUrlTool.execute({ url: 'https://example.com/' }, ctx);
      expect(result.output).toContain('no any');
    } finally {
      Object.defineProperty(AbortSignal, 'any', {
        value: originalAny,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe('web_search fallback arms', () => {
  it('includes the server message in an error response', async () => {
    process.env.ZAI_API_KEY = 'test-key';
    fetchMock.mockResolvedValueOnce(searchResponse({ message: 'search exploded' }, 500));
    await expect(webSearchTool.execute({ query: 'testing' }, ctx)).rejects.toThrow(
      /HTTP 500: search exploded/,
    );
  });

  it('falls back to the link when a result has no title', async () => {
    process.env.ZAI_API_KEY = 'test-key';
    fetchMock.mockResolvedValueOnce(
      searchResponse({
        search_result: [{ link: 'https://example.com/a', content: 'snippet' }],
      }),
    );
    const result = await webSearchTool.execute({ query: 'testing' }, ctx);
    expect(result.output).toContain('https://example.com/a');
  });

  it('omits the message suffix when an error response has none', async () => {
    process.env.ZAI_API_KEY = 'test-key';
    fetchMock.mockResolvedValueOnce(searchResponse({}, 500));
    await expect(webSearchTool.execute({ query: 'testing' }, ctx)).rejects.toThrow(
      /Web search failed: HTTP 500$/,
    );
  });

  it('returns no results when items carry neither title nor link', async () => {
    process.env.ZAI_API_KEY = 'test-key';
    fetchMock.mockResolvedValueOnce(searchResponse({ search_result: [{ content: 'only' }] }));
    const result = await webSearchTool.execute({ query: 'testing' }, ctx);
    expect(result.output).toContain('No results found.');
  });
});
