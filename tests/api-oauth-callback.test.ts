import { describe, expect, it } from 'vitest';
import { renderCallback } from '@/app/api/providers/[id]/oauth/callback/route';

describe('OAuth callback page', () => {
  it('embeds parseable JSON instead of HTML-escaped entities', async () => {
    const response = renderCallback('anthropic', true, 'Connected (sk-…1234).');
    const html = await response.text();
    const match = html.match(
      /<script type="application\/json" id="payload" nonce="[^"]+">([\s\S]*?)<\/script>/,
    );
    expect(match).not.toBeNull();
    const payload = JSON.parse(match![1]!) as {
      source: string;
      providerId: string;
      ok: boolean;
      message: string;
    };
    expect(payload).toEqual({
      source: 'forge-oauth',
      providerId: 'anthropic',
      ok: true,
      message: 'Connected (sk-…1234).',
    });
    expect(html).not.toContain('&quot;');
    expect(html).not.toContain(
      "postMessage(JSON.parse(document.getElementById('payload')?.textContent ||",
    );
  });

  it('neutralizes quotes and script tags reflected in the error message', async () => {
    const hostile = `Authorization failed: ';alert(1);//</script><script>alert(2)</script>`;
    const response = renderCallback('anthropic', false, hostile);
    const html = await response.text();
    expect(html).not.toContain('</script><script>alert(2)</script>');
    // The payload keeps the message but escapes the tag-opening character.
    expect(html).toContain('\\u003cscript\\u003ealert(2)');
    // The executable script must not embed the reflected message at all.
    const executable = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)];
    expect(executable).toHaveLength(1);
    expect(executable[0]![1]).not.toContain('alert(1)');
    expect(response.headers.get('Content-Security-Policy')).toContain("script-src 'nonce-");
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('targets the app origin instead of any opener', async () => {
    const html = await renderCallback('anthropic', true, 'Connected.').text();
    expect(html).toContain('window.opener.postMessage(data, window.location.origin)');
    expect(html).not.toContain("postMessage(data, '*')");
  });
});
