import { randomUUID } from 'node:crypto';
import { getBootId, isVercelDeployment } from '../deploy-target';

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

/**
 * Popup callback page shared by the app callback route and the ChatGPT
 * loopback listener. `targetOrigin` is the opener's origin to post to;
 * loopback pages must name the app origin explicitly because their own
 * origin is the loopback listener, while app-origin pages may omit it
 * and post to their own origin.
 */
export function renderOAuthCallback(
  providerId: string,
  ok: boolean,
  message: string,
  targetOrigin?: string,
): Response {
  const payload = jsonForScript({ source: 'forge-oauth', providerId, ok, message });
  const nonce = randomUUID();
  const target = targetOrigin ? JSON.stringify(targetOrigin) : 'window.location.origin';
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
            window.opener.postMessage(data, ${target});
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
