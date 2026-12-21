import { REDACTED, isDigitTokenCounter, isTokenMetadataName } from './redact-shapes';

/**
 * Conservative end-anchored masking for assistant truncation boundaries.
 * Opt-in only: never called inside public redactText/redactDeep. Returns the
 * input unchanged or replaces exactly the maximal trailing incomplete
 * credential candidate with `[redacted]`; earlier bytes stay identical.
 * Linear scans only (lastIndexOf plus one trailing-token pass).
 */
const TOKEN_PREFIXES = [
  'sk-ant-',
  'sk-',
  'gsk_',
  'AIza',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'github_pat_',
  'AKIA',
  'eyJ',
];
const ASSIGNMENT_KEYWORDS = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'authorization',
  'credential',
  'api-key',
  'apikey',
  'api_key',
  'private-key',
  'private_key',
  'access_token',
  'access-token',
  'refresh_token',
  'refresh-token',
  'auth_token',
  'auth-token',
  'id-token',
  'id_token',
  'client_secret',
  'client-secret',
  'token',
];

const isTokenChar = (ch: string): boolean => /[A-Za-z0-9_.\-]/.test(ch);

function isCanonicalIpv4(host: string): boolean {
  const parts = host.split('.');
  return (
    parts.length === 4 &&
    parts.every((part) => {
      if (!/^\d{1,3}$/.test(part)) return false;
      if (part.length > 1 && part.startsWith('0')) return false;
      return Number(part) <= 255;
    })
  );
}

/** Trailing whitespace-delimited token span [start, end). */
function trailingToken(text: string): { start: number; token: string } {
  let start = text.length;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start -= 1;
  return { start, token: text.slice(start) };
}

/** URL userinfo candidate start, or -1. */
function urlCandidate(text: string): number {
  const { start: tokenStart, token } = trailingToken(text);
  const schemeIdx = token.lastIndexOf('://');
  if (schemeIdx === -1) return -1;
  let schemeStart = schemeIdx;
  while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(token[schemeStart - 1]!)) schemeStart -= 1;
  if (schemeStart === schemeIdx || !/[A-Za-z]/.test(token[schemeStart]!)) return -1;
  const rest = token.slice(schemeIdx + 3);
  const authorityEndRel = rest.search(/[/?#]/);
  const closed = authorityEndRel !== -1;
  let authority = closed ? rest.slice(0, authorityEndRel) : rest;
  // A trailing [redacted] marker already covers the whole password;
  // check before punctuation stripping would eat its closing bracket.
  {
    const colon = authority.indexOf(':');
    if (colon >= 0 && authority.slice(colon + 1) === REDACTED) return -1;
  }
  // Sentence punctuation and closing delimiters trailing a complete
  // authority are prose, not host/port bytes. A trailing colon strips
  // too, but if stripping erases the authority's only colon the result
  // is an ambiguous/incomplete credential and stays fail-closed.
  const hadColon = authority.includes(':');
  while (authority.length > 0 && /[.,;:!?)\]}>"'`]/.test(authority[authority.length - 1]!)) {
    authority = authority.slice(0, -1);
  }
  if (hadColon && !authority.includes(':')) return tokenStart + schemeStart;
  // Bracketed IPv6 literals are ordinary; a '[' elsewhere (a marker) is not.
  const bracketIdx = authority.indexOf('[');
  if (bracketIdx === 0 || (bracketIdx > 0 && authority[bracketIdx - 1] === '@')) return -1;
  if (authority.includes('@')) return -1; // complete userinfo: standard pass owns it
  const colon = authority.indexOf(':');
  if (colon === -1) return -1;
  const host = authority.slice(0, colon);
  const afterColon = authority.slice(colon + 1);
  if (afterColon === REDACTED) return -1; // marker covers the whole password
  const candidateStart = tokenStart + schemeStart;
  const numericPort =
    /^\d+$/.test(afterColon) && Number(afterColon) >= 1 && Number(afterColon) <= 65535;
  if (closed) return numericPort ? -1 : candidateStart;
  if (numericPort && (host.toLowerCase() === 'localhost' || isCanonicalIpv4(host))) return -1;
  return candidateStart; // fail closed on ambiguous or non-port authorities
}

/** Trailing token-prefix candidate start, or -1. */
function tokenCandidate(text: string): number {
  let start = text.length;
  while (start > 0 && isTokenChar(text[start - 1]!)) start -= 1;
  if (start === text.length) return -1;
  const word = text.slice(start);
  for (const prefix of TOKEN_PREFIXES) {
    if (word.startsWith(prefix) && word.length > prefix.length) return start;
  }
  return /^xox[bpars]-/.test(word) && word.length > 5 ? start : -1;
}

/**
 * Benign bare status words the standard redactor also leaves readable
 * after strong credential keys (`Authorization: none`, `Bearer missing`).
 * Shared by the assignment and auth tail candidates so completed prose
 * like "The password: none" or "Run basic checks" is not rewritten.
 */
const BENIGN_BARE_VALUE =
  /^(?:bearer|basic|unset|missing|none|null|false|true|off|on|empty|absent|unknown)$/i;

/**
 * Authorization/Bearer/Basic candidate start, or -1. The labelled path
 * stays case-insensitive on the original text (indices stay valid for
 * any Unicode input). The unlabelled scheme path requires the
 * capitalized scheme word (`Bearer`/`Basic`): lowercase prose such as
 * "Run basic checks" is ordinary text, while the pinned
 * `note Bearer abcdef` boundary still masks fail-closed.
 */
function authCandidate(text: string): number {
  let labelIdx = -1;
  for (const match of text.matchAll(/authorization/gi)) labelIdx = match.index;
  if (labelIdx !== -1) {
    const suffix = text.slice(labelIdx);
    const match =
      /^(?:authorization\s*:\s*)?(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]+)$/i.exec(suffix) ??
      /^authorization\s*:\s*([^\s]+)$/i.exec(suffix);
    const value = match?.[1];
    if (value !== undefined && value !== REDACTED && !BENIGN_BARE_VALUE.test(value)) {
      return labelIdx;
    }
    // Labelled but benign/invalid: fall through so a later capitalized
    // scheme can still be judged on its own (its benign/length checks
    // below keep `Authorization: Bearer none` readable).
  }
  let bearerIdx = -1;
  for (const match of text.matchAll(/\b(?:Bearer|Basic)/g)) bearerIdx = match.index;
  if (bearerIdx === -1) return -1;
  const match = /^(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]+)$/.exec(text.slice(bearerIdx));
  const value = match?.[1];
  if (value === undefined || value === REDACTED || BENIGN_BARE_VALUE.test(value)) return -1;
  return value.length < 6 ? -1 : bearerIdx;
}

/**
 * Validates the value after a separator at `sep` in the
 * trailing-whitespace-trimmed core. Quoted values mask when unterminated
 * or ending at the closing quote; trailing prose after a closed quote is
 * not part of the credential. JSON delimiters trailing a numeric counter
 * value do not defeat the counter exception. Index scans with early exit
 * keep repeated invalid candidates bounded by the next delimiter.
 */
function assignmentValueOk(
  text: string,
  ident: string,
  sep: number,
  lastWhitespace: number,
): boolean {
  const len = text.length;
  let valueStart = sep + 1;
  if (text[sep] === '=' && text[valueStart] === '>') valueStart += 1;
  while (valueStart < len && /\s/.test(text[valueStart]!)) valueStart += 1;
  if (valueStart >= len) return false;
  const quote = text[valueStart] === '"' || text[valueStart] === "'" ? text[valueStart] : undefined;
  const innerStart = quote !== undefined ? valueStart + 1 : valueStart;
  let valueEnd = len;
  if (quote !== undefined) {
    let closing = -1;
    for (let i = innerStart; i < len; i += 1) {
      if (text[i] === '\\') {
        i += 1;
        continue;
      }
      if (text[i] === quote) {
        closing = i;
        break;
      }
    }
    if (closing !== -1) {
      for (let i = closing + 1; i < len; i += 1) {
        if (!/\s/.test(text[i]!)) return false;
      }
      valueEnd = closing;
    }
  } else if (lastWhitespace >= innerStart) {
    // Any whitespace after the value start makes earlier prose, not a
    // trailing credential. The caller precomputes the last whitespace
    // index once so repeated invalid candidates reject in O(1) instead
    // of rescanning the whole remaining suffix each time.
    return false;
  }
  if (valueEnd - innerStart === REDACTED.length && text.slice(innerStart, valueEnd) === REDACTED) {
    return false;
  }
  // Mirror the standard redactor's bare-value rules: benign status words
  // stay readable after any key, and short bare values stay readable
  // after generic keys such as `token` (strong keys still mask short
  // malformed values fail-closed at an assistant boundary).
  if (quote === undefined && valueEnd - innerStart < 8) {
    const bare = text.slice(innerStart, valueEnd);
    if (BENIGN_BARE_VALUE.test(bare)) return false;
    if (
      !/(?:password|passwd|pwd|secret|api[-_]?key|apikey|authorization|private[-_]?key|credential|(?:totp|otp)(?![a-z0-9]))/i.test(
        ident,
      )
    ) {
      return false;
    }
  }
  let counterEnd = valueEnd;
  while (counterEnd > innerStart && /[,}\]]/.test(text[counterEnd - 1]!)) counterEnd -= 1;
  if (counterEnd > innerStart) {
    let digits = true;
    for (let i = innerStart; i < counterEnd; i += 1) {
      if (!/[0-9]/.test(text[i]!)) {
        digits = false;
        break;
      }
    }
    if (digits && isDigitTokenCounter(ident, text.slice(innerStart, counterEnd))) return false;
  }
  return true;
}

/**
 * Earliest credential-named assignment candidate start, or -1. One
 * left-to-right pass parses each identifier run once: a keyword inside a
 * value can still pose as a later label, but the earliest outer valid
 * candidate wins, so masking never starts inside an outer quoted value
 * and leaks only its tail. Runs with no following separator never rescan.
 */
function assignmentCandidate(text: string): number {
  const len = text.length;
  let lastWhitespace = -1;
  for (let k = 0; k < len; k += 1) {
    if (/\s/.test(text[k]!)) lastWhitespace = k;
  }
  let i = 0;
  while (i < len) {
    if (!/[A-Za-z0-9_.-]/.test(text[i]!)) {
      i += 1;
      continue;
    }
    const runStart = i;
    while (i < len && /[A-Za-z0-9_.-]/.test(text[i]!)) i += 1;
    const ident = text.slice(runStart, i);
    const lower = ident.toLowerCase();
    if (!ASSIGNMENT_KEYWORDS.some((keyword) => lower.includes(keyword))) {
      // OTP names match whole identifier segments only, so unrelated words
      // containing the letters (hotpot, prototype) stay readable prose.
      if (!lower.includes('otp')) continue;
      const segments = lower.split(/[_\-.]+/);
      if (!segments.includes('otp') && !segments.includes('totp')) continue;
    }
    if (isTokenMetadataName(ident)) continue;
    let sepIdx = i;
    while (sepIdx < len && /\s|["']/.test(text[sepIdx]!)) sepIdx += 1;
    // A `>` directly before `=` belongs to the separator (`>=`), matching
    // the `=>` form assignmentValueOk skips after an `=` separator.
    if (text[sepIdx] === '>' && text[sepIdx + 1] === '=') sepIdx += 1;
    if (sepIdx >= len || (text[sepIdx] !== '=' && text[sepIdx] !== ':')) continue;
    let start = runStart;
    if (start > 0 && (text[start - 1] === '"' || text[start - 1] === "'")) start -= 1;
    if (assignmentValueOk(text, ident, sepIdx, lastWhitespace)) return start;
  }
  return -1;
}

/** Partial private-key header candidate start, or -1. */
function privateKeyCandidate(text: string): number {
  const idx = text.lastIndexOf('-----BEGIN ');
  if (idx === -1) return -1;
  const rest = text.slice(idx);
  if (rest.includes('\n')) return -1;
  if (!rest.includes('PRIVATE')) return -1;
  if (/PRIVATE[\s\S]*-----$/.test(rest)) return -1;
  return idx;
}

/**
 * Longest prefix of `secret` that is a suffix of `text`, via one KMP
 * automaton pass per secret: O(|secret| + |text|) with no per-length
 * slicing, unlike the repeated endsWith scan it replaces.
 */
function longestSecretPrefixSuffix(text: string, secret: string): number {
  const m = secret.length;
  const pi = new Array<number>(m).fill(0);
  for (let i = 1, k = 0; i < m; i += 1) {
    while (k > 0 && secret[i] !== secret[k]) k = pi[k - 1]!;
    if (secret[i] === secret[k]) k += 1;
    pi[i] = k;
  }
  let matched = 0;
  for (let i = 0; i < text.length; i += 1) {
    while (matched > 0 && (matched >= m || text[i] !== secret[matched])) matched = pi[matched - 1]!;
    if (matched < m && text[i] === secret[matched]) matched += 1;
  }
  return matched;
}

/** Configured-secret trailing-prefix candidate start (>=6 chars), or -1. */
function secretPrefixCandidate(text: string, secrets: ReadonlyArray<string>): number {
  let earliest = -1;
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 6) continue;
    const matched = longestSecretPrefixSuffix(text, secret);
    if (matched < 6) continue;
    const start = text.length - matched;
    if (earliest === -1 || start < earliest) earliest = start;
  }
  return earliest;
}

export function redactIncompleteCredentialTail(
  text: string,
  secrets: ReadonlyArray<string> = [],
): string {
  if (!text) return text;
  // Trailing whitespace after an incomplete credential must not hide it:
  // candidates anchor to the last non-whitespace byte, and the whitespace
  // itself is preserved after the mask.
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1;
  const core = end === text.length ? text : text.slice(0, end);
  const trailing = text.slice(end);
  const candidates = [
    urlCandidate(core),
    tokenCandidate(core),
    authCandidate(core),
    assignmentCandidate(core),
    privateKeyCandidate(core),
    secretPrefixCandidate(core, secrets),
  ].filter((start) => start >= 0);
  if (candidates.length === 0) return text;
  return core.slice(0, Math.min(...candidates)) + REDACTED + trailing;
}
