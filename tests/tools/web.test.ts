import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertPublicUrl, fetchUrlTool, webSearchTool } from '@/lib/tools/web';
import { ToolInputError } from '@/lib/tools/types';
import type { ToolContext } from '@/lib/tools/types';

const lookupMock = vi.hoisted(() => vi.fn());

vi.mock('node:dns/promises', () => ({ lookup: lookupMock }));

const fetchMock = vi.fn();

const ctx: ToolContext = {
  sessionId: 'test',
  callId: 'call',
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

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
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
    fetchMock.mockResolvedValueOnce(
      htmlResponse(
        '<html><head><title>Doc</title></head><script>bad()</script><style>x</style><h1>Doc</h1><p>Hello &amp; bye</p></html>',
      ),
    );
    const result = await fetchUrlTool.execute({ url: 'https://example.com' }, ctx);
    expect(result.output).toContain('# Doc');
    expect(result.output).toContain('Hello & bye');
    expect(result.output).not.toContain('bad()');
  });

  it('rejects malformed urls and unreadable pages', async () => {
    await expect(fetchUrlTool.execute({ url: 'not-a-url' }, ctx)).rejects.toThrow(ToolInputError);
    fetchMock.mockResolvedValueOnce(
      htmlResponse('<html><body><script>only()</script></body></html>'),
    );
    await expect(fetchUrlTool.execute({ url: 'https://example.com/empty' }, ctx)).rejects.toThrow(
      /no readable content/,
    );
    fetchMock.mockRejectedValueOnce(new Error('socket hung up'));
    await expect(fetchUrlTool.execute({ url: 'https://example.com/fail' }, ctx)).rejects.toThrow(
      /Fetch failed: socket hung up/,
    );
  });

  it('follows a public redirect and reads the final page', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://example.com/final' } }),
    );
    fetchMock.mockResolvedValueOnce(
      htmlResponse('<html><head><title>Final</title></head><body><p>landed</p></body></html>'),
    );
    const result = await fetchUrlTool.execute({ url: 'https://example.com/start' }, ctx);
    expect(result.output).toContain('# Final');
    expect(result.output).toContain('landed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses redirects into private addresses', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } }),
    );
    await expect(fetchUrlTool.execute({ url: 'https://example.com/start' }, ctx)).rejects.toThrow(
      /private or local/,
    );
  });

  it('refuses hostnames that resolve to private addresses', async () => {
    lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    await expect(fetchUrlTool.execute({ url: 'https://evil.example/' }, ctx)).rejects.toThrow(
      /private or local/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unsupported content types', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('binary', {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    );
    await expect(fetchUrlTool.execute({ url: 'https://example.com/file' }, ctx)).rejects.toThrow(
      /Unsupported content type/,
    );
  });

  it('falls through to fetch when DNS lookup fails', async () => {
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
    fetchMock.mockResolvedValueOnce(
      htmlResponse('<html><body><p>looked up nothing</p></body></html>'),
    );
    const result = await fetchUrlTool.execute({ url: 'https://no-dns.example/' }, ctx);
    expect(result.output).toContain('looked up nothing');
    expect(result.output).toContain('# https://no-dns.example/');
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
      fetchMock.mockClear();
      await expect(fetchUrlTool.execute({ url: 'https://evil.example/' }, ctx)).rejects.toThrow(
        /private or local/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it('rejects redirects without a location and redirect loops', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302 }));
    await expect(fetchUrlTool.execute({ url: 'https://example.com/start' }, ctx)).rejects.toThrow(
      /no Location header/,
    );
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://example.com/loop' } }),
    );
    await expect(fetchUrlTool.execute({ url: 'https://example.com/loop' }, ctx)).rejects.toThrow(
      /Too many redirects/,
    );
  });

  it('rejects oversized and empty bodies', async () => {
    fetchMock.mockResolvedValueOnce(htmlResponse('x'.repeat(2_000_001)));
    await expect(fetchUrlTool.execute({ url: 'https://example.com/big' }, ctx)).rejects.toThrow(
      /larger than 2 MB/,
    );
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    );
    await expect(fetchUrlTool.execute({ url: 'https://example.com/empty' }, ctx)).rejects.toThrow(
      /no readable content/,
    );
  });

  it('rejects schema failures and non-Error fetch rejections', async () => {
    await expect(fetchUrlTool.execute({ url: 123 } as never, ctx)).rejects.toThrow(ToolInputError);
    fetchMock.mockRejectedValueOnce('plain fetch failure');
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
    ]) {
      expect(() => assertPublicUrl(url)).toThrow(/private or local/);
    }
  });
});
