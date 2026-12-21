/**
 * Masks passwords in URL userinfo (`scheme://user:pass@host`, empty user
 * allowed); segments stop at authority boundaries (`/`, `?`, `#`). The
 * scanner walks each authority span once (stopping at an embedded next
 * scheme), so long inputs stay linear. Password runs to the last `@`
 * in the authority. Apostrophes are quote-context aware: inside a
 * single-quoted field only word-internal ones join (a closing quote
 * never does); unquoted userinfo also joins before `-_.:@`.
 */
const SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\//gi;
const AUTHORITY_STOP = /[\s/"`<>?#]/;
const SCHEME_CHAR = /[A-Za-z0-9+.-]/;
const APOSTROPHE_FOLLOWER = /[A-Za-z0-9_\-@:.]/;

export function maskUrlPasswords(text: string): string {
  let out = '';
  let cursor = 0;
  SCHEME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SCHEME_RE.exec(text)) !== null) {
    const schemeStart = match.index;
    const authorityStart = schemeStart + match[0].length;
    let end = authorityStart;
    while (end < text.length) {
      const ch = text[end]!;
      if (ch === "'") {
        const next = text[end + 1];
        if (next === undefined || !APOSTROPHE_FOLLOWER.test(next)) break;
        end += 1;
        continue;
      }
      if (AUTHORITY_STOP.test(ch)) break;
      if (ch === ':' && text[end + 1] === '/' && text[end + 2] === '/') {
        // An embedded next scheme ends this span; it is rescanned and
        // masked as its own URL instead of being consumed as host text.
        let start = end;
        while (start > authorityStart && SCHEME_CHAR.test(text[start - 1]!)) start -= 1;
        if (start < end && /[A-Za-z]/.test(text[start]!)) {
          end = start;
          break;
        }
      }
      end += 1;
    }
    const quoted = schemeStart > 0 && text[schemeStart - 1] === "'";
    out +=
      text.slice(cursor, schemeStart) + maskAuthoritySpan(text.slice(schemeStart, end), quoted);
    cursor = end;
    SCHEME_RE.lastIndex = end;
  }
  return out + text.slice(cursor);
}

function maskAuthoritySpan(url: string, quoted: boolean): string {
  const start = url.indexOf('://') + 3;
  const rest = url.slice(start);
  const colon = rest.indexOf(':');
  const lastAt = rest.lastIndexOf('@');
  // A password colon must sit inside the userinfo (before the last
  // `@`); a colon after it is a host port, not a credential separator.
  // Usernames may themselves contain `@` (email-shaped), so only the
  // last `@` delimits the host.
  if (colon === -1 || lastAt === -1 || colon > lastAt) return url;
  const username = rest.slice(0, colon);
  for (let i = 0; i < username.length; i += 1) {
    if (username[i] !== "'") continue;
    const next = username[i + 1] ?? ':';
    const ok = quoted ? /[A-Za-z0-9:]/.test(next) : APOSTROPHE_FOLLOWER.test(next);
    if (!ok) return url;
  }
  const region = rest.slice(colon + 1);
  const lastAtInRegion = lastAt - colon - 1;
  if (lastAtInRegion <= 0) return url;
  const firstAt = region.indexOf('@');
  let limit = lastAtInRegion;
  for (let i = 0; i < lastAtInRegion; i += 1) {
    if (region[i] !== "'") continue;
    const next = region[i + 1]!;
    const ok = quoted ? i < firstAt && /[A-Za-z0-9]/.test(next) : APOSTROPHE_FOLLOWER.test(next);
    if (!ok) {
      limit = i;
      break;
    }
  }
  let delimiter = -1;
  for (let i = Math.min(lastAtInRegion, limit); i > 0; i -= 1) {
    if (region[i] === '@') {
      delimiter = i;
      break;
    }
  }
  if (delimiter <= 0) return url;
  return `${url.slice(0, start + colon + 1)}[redacted]@${region.slice(delimiter + 1)}`;
}
