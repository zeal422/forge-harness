import { randomUUID } from 'node:crypto';
import { getStore } from '@/lib/db';
import { exchangeOAuthCode } from '@/lib/providers/oauth';
import { getProviderPreset } from '@/lib/providers/registry';
import { ProviderError, type ProviderCredentialSummary } from '@/lib/providers/types';
import { summarizeCredentials } from '@/lib/providers/credentials';
import { getBootId, isVercelDeployment } from '@/lib/deploy-target';
export const maxDuration = 300;

type RouteContext = { params: Promise<{ id: string }> };

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]!);
}

/**
 * Serializes JSON for a <script type="application/json"> data block. The
 * block is raw text, so HTML entities would reach JSON.parse verbatim; the
 * only characters that must be escaped are the ones that could close the
 * script tag or break JavaScript string parsing.
 */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderCallback(providerId: string, ok: boolean, message: string): Response {
  const payload = jsonForScript({ source: 'forge-oauth', providerId, ok, message });
  const nonce = randomUUID();
  const html = `<!doctype html>
<html>
  <body>
    <p id="status">${escapeHtml(message)}</p>
    <script type="application/json" id="payload" nonce="${nonce}">${payload}</script>
    <script nonce="${nonce}">
      (function () {
        try {
          var element = document.getElementById('payload');
          var data = element ? JSON.parse(element.textContent) : null;
          if (data && window.opener) {
            window.opener.postMessage(data, window.location.origin);
          }
        } catch (error) {}
        setTimeout(function () { window.close(); }, 600);
      })();
    </script>
  </body>
</html>`;
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
      'Referrer-Policy': 'no-referrer',
      ...(isVercelDeployment() ? { 'x-forge-boot-id': getBootId() } : {}),
    },
  });
}

export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const preset = getProviderPreset(id);
  if (!preset) return renderCallback(id, false, 'Unknown provider.');
  const url = new URL(req.url);
  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (error) {
    return renderCallback(id, false, `Authorization failed: ${error}`);
  }
  if (!code || !state) {
    return renderCallback(id, false, 'Missing authorization code or state.');
  }
  try {
    const credential = await exchangeOAuthCode(id, { code, state });
    const store = getStore();
    store.setProviderCredential(id, { ...credential, accountLabel: 'OAuth account' });
    const summary = summarizeCredentials(store).find((item) => item.providerId === id) as
      ProviderCredentialSummary | undefined;
    return renderCallback(
      id,
      true,
      summary?.preview ? `Connected (${summary.preview}).` : 'Connected.',
    );
  } catch (caught) {
    const message =
      caught instanceof ProviderError
        ? caught.message
        : caught instanceof Error
          ? caught.message
          : 'OAuth callback failed.';
    return renderCallback(id, false, message);
  }
}
