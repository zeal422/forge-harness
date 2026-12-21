/**
 * Secret redaction for tool output and arguments: bash, web, and every
 * persisted tool result pass through here before store, transcript, or
 * model. Explicit reads are exempt except credential-shaped files.
 */

import { maskUrlPasswords } from './redact-url';

export const REDACTED = '[redacted]';

/**
 * Credential-shaped tokens anchored to their provider's documented prefix
 * so ordinary prose and file paths never match.
 */
const VALUE_PATTERNS: RegExp[] = [
  // OpenAI / Anthropic style keys (sk-..., sk-ant-...).
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgsk_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}\b/g,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[bpars]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16,}\b/g,
  // JWTs (three base64url segments).
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

/**
 * Masks PEM/OpenSSH/PGP private-key armor blocks whole (body lines match no
 * value pattern). IndexOf scan, not lazy regex (repeated BEGIN markers with
 * no END rescanned quadratically); unterminated blocks mask to end of input.
 */
function maskPrivateKeyBlocks(input: string): string {
  let output = '';
  let emitCursor = 0;
  let scan = 0;
  // Cached marker positions: a search that reached end of input stays
  // valid at later scan positions, so repeated public-key blocks do not
  // rescan the suffix for a marker type that never occurs.
  let pemPos = -2;
  let ssh2Pos = -2;
  // Cached line boundary: forward-only searches stay valid at later positions.
  let cachedLineEnd = -2;
  const lineEndFrom = (from: number): number => {
    if (cachedLineEnd === -2 || (cachedLineEnd !== -1 && cachedLineEnd < from)) {
      cachedLineEnd = input.indexOf('\n', from);
    }
    return cachedLineEnd;
  };
  while (scan < input.length) {
    if (pemPos === -2 || (pemPos !== -1 && pemPos < scan)) {
      pemPos = input.indexOf('-----BEGIN ', scan);
    }
    if (ssh2Pos === -2 || (ssh2Pos !== -1 && ssh2Pos < scan)) {
      ssh2Pos = input.indexOf('---- BEGIN SSH2 ', scan);
    }
    const pemBegin = pemPos;
    const ssh2Begin = ssh2Pos;
    let begin = -1;
    let dashes = 5;
    let markerLength = 11;
    if (pemBegin !== -1 && (ssh2Begin === -1 || pemBegin < ssh2Begin)) {
      begin = pemBegin;
    } else if (ssh2Begin !== -1) {
      begin = ssh2Begin;
      dashes = 4;
      markerLength = 16;
    }
    if (begin === -1) break;
    const dashSeq = '-'.repeat(dashes);
    // The closing delimiter must sit on the BEGIN line itself. Searching
    // the whole suffix lets a malformed header (no closing dashes on its
    // line) claim a later marker's dashes and skip that later block.
    const headerLineEnd = lineEndFrom(begin + markerLength);
    const headerLimit = headerLineEnd === -1 ? input.length : headerLineEnd;
    const headerClose = input.indexOf(dashSeq, begin + markerLength);
    // Dashes that themselves begin the next BEGIN marker are not this
    // header's closing delimiter: resume scanning at that marker.
    const closesOnNextBegin =
      headerClose !== -1 &&
      (input.startsWith(`${dashSeq}BEGIN `, headerClose) ||
        input.startsWith(`${dashSeq} BEGIN `, headerClose));
    if (closesOnNextBegin) {
      scan = headerClose;
      continue;
    }
    if (headerClose === -1 || headerClose + dashes > headerLimit) {
      scan = begin + markerLength;
      continue;
    }
    const header = input.slice(begin, headerClose + dashes);
    if (!header.includes('PRIVATE KEY')) {
      scan = headerClose + dashes;
      continue;
    }
    const afterHeader = headerClose + dashes;
    const endMarker = dashes === 5 ? '-----END ' : '---- END SSH2 ';
    let endBegin = input.indexOf(endMarker, afterHeader);
    let endHeaderClose = endBegin === -1 ? -1 : input.indexOf(dashSeq, endBegin + endMarker.length);
    // PGP/SSH2 Comment headers can quote a fake END; accept those ENDs
    // only as complete delimiter lines so the body stays masked.
    const requireCompleteEndLine = dashes === 4 || header.includes('PGP PRIVATE KEY BLOCK');
    while (requireCompleteEndLine && endBegin !== -1 && endHeaderClose !== -1) {
      const endLineEnd = lineEndFrom(endBegin);
      const endLimit = endLineEnd === -1 ? input.length : endLineEnd;
      const afterClose = endHeaderClose + dashes;
      const atLineStart = endBegin === 0 || input[endBegin - 1] === '\n';
      const completeLine =
        atLineStart &&
        afterClose <= endLimit &&
        (afterClose >= input.length || input[afterClose] === '\n' || input[afterClose] === '\r');
      if (completeLine) break;
      endBegin = input.indexOf(endMarker, endBegin + endMarker.length);
      endHeaderClose = endBegin === -1 ? -1 : input.indexOf(dashSeq, endBegin + endMarker.length);
    }
    const endHeader = endHeaderClose === -1 ? '' : input.slice(endBegin, endHeaderClose + dashes);
    if (endBegin === -1 || endHeaderClose === -1 || !endHeader.includes('PRIVATE KEY')) {
      output += input.slice(emitCursor, begin) + REDACTED;
      emitCursor = input.length;
      break;
    }
    output += input.slice(emitCursor, begin) + REDACTED;
    emitCursor = endHeaderClose + dashes;
    scan = emitCursor;
  }
  return output + input.slice(emitCursor);
}

/** Secret-named assignments; only the value masks. Key quantifiers capped ({0,40}, quadratic backtrack); quoted values scan to closing quote. OTP names need a non-alphanumeric follow edge. */
const ASSIGNMENT_PATTERN =
  /([\w./-]{0,40}(?:api[-_]?key|apikey|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|token|password|passwd|pwd|authorization|private[-_]?key|credential|(?:totp|otp)(?![a-z0-9]))[\w-]{0,40}["']?\s*(?:=>|[=:])\s*)(?:(["'])((?:\\[\s\S]|\\$|[^\\])*?)(\2|$)|([^\s"'`]{1,}))/gi;

/** Strong credential names mask values regardless of length; generic keys (`token`, counters) keep short prose readable. */
const STRONG_CREDENTIAL_KEY =
  /(?:password|passwd|pwd|secret|api[-_]?key|apikey|authorization|private[-_]?key|credential|(?:totp|otp)(?![a-z0-9]))/i;

/** Whole-line assignments for credential-shaped files; digit/diff/comment prefixes tolerated. Quantifiers stay split-guarded against quadratic backtracking. */
const ENV_ASSIGNMENT_PATTERN =
  /((?:^|\n)[ \t]*(?:\d+(?=[ \t+\-#:]|export[ \t])[ \t:]*)?(?:(?:[+\-]{1,2}[ \t]*)?(?:#+[ \t]*)?|(?:#+[ \t]*)(?:[+\-]{1,2}[ \t]*)?)(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*)(?:(["'])((?:\\[\s\S]|\\$|[^\\])*?)(\2|$)|([^\r\n]*))/g;

/**
 * True only for known token counter/expiry shapes (`max_tokens`,
 * `access_token_expires_at`); other token-named digit values are credentials.
 */
export function isDigitTokenCounter(name: string, value: string | number): boolean {
  if (!/^\d+$/.test(String(value))) return false;
  // Final identifier segment, snake-cased first so camelCase keys match.
  // Text assignment prefixes carry quotes and separators around the key.
  const ident = (toSnakeKey(name).match(/[a-z0-9_]+/g) ?? []).at(-1) ?? '';
  if (!ident || /otp/i.test(ident)) return false;
  if (
    /(?:secret|password|passwd|api[-_]?key|apikey|authorization|private[-_]?key|credential)/i.test(
      ident,
    )
  ) {
    return false;
  }
  return (
    /(?:^|_)(?:max|prompt|total|input|output|completion|reasoning|cached)_tokens?$/.test(ident) ||
    /_count$/.test(ident) ||
    /_expires(?:_at|_in)?$/.test(ident) ||
    (ident.endsWith('_at') && ident.includes('token'))
  );
}

export interface RedactionOptions {
  /** Configured secret values (API keys, tokens) that must never leak verbatim. */
  secrets?: ReadonlyArray<string>;
  /** Mask every assignment value; credential-file reads only. */
  maskAllAssignments?: boolean;
  /**
   * Return the original container when nothing masked. Read-copy paths
   * only (stored tool-call serialization): live callers mutate the
   * redacted copy they receive, so the default always copies.
   */
  preserveIdentity?: boolean;
}

export { maskUrlPasswords };

/** Replaces every credential-shaped value in `input` with `[redacted]`. */
export function redactText(input: string, options: RedactionOptions = {}): string {
  return redactTextInternal(input, options, 0);
}

function redactTextInternal(input: string, options: RedactionOptions, depth: number): string {
  let output = input;
  // Configured secrets first (exact values); non-string entries skip.
  for (const secret of options.secrets ?? []) {
    if (typeof secret === 'string' && secret.length >= 6) {
      output = output.split(secret).join(REDACTED);
    }
  }
  for (const pattern of VALUE_PATTERNS) {
    // No capture group -> replace() passes the offset as the second callback
    // argument, so these patterns must use a plain string replacement.
    output = output.replace(pattern, REDACTED);
  }
  output = maskPrivateKeyBlocks(output);
  // Explicit Authorization headers always drop the credential token at
  // any length (the header prefix keeps its spacing and the scheme keeps
  // its casing); bare scheme words in ordinary prose keep the 12-char
  // heuristic below so short prose mentions stay readable.
  output = output.replace(
    /\b(authorization\s*:\s*)(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    (_match, headerPrefix, scheme) => `${headerPrefix}${scheme} ${REDACTED}`,
  );
  output = output.replace(
    /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    (_match, scheme) => `${scheme} ${REDACTED}`,
  );
  // Keyword gate: every assignment alternative contains one of these, so clean strings skip the scan.
  if (/key|secret|token|password|passwd|pwd|authorization|credential|otp/i.test(output))
    output = output.replace(
      ASSIGNMENT_PATTERN,
      (
        match,
        prefix: string,
        quote: string | undefined,
        quoted: string | undefined,
        closing: string | undefined,
        bare: string | undefined,
      ) => {
        const value = quoted ?? bare ?? '';
        // Metadata assignments describe a token rather than being one.
        // Legitimate values pass through, but credential-bearing content
        // nested in the value (assignments, secrets, URL passwords) masks.
        if (isTokenMetadataName(prefix)) {
          // Depth-capped: deeply nested assignments mask the remaining value.
          const nested =
            depth >= 8 && value ? REDACTED : redactTextInternal(value, options, depth + 1);
          const safeValue = maskUrlPasswords(nested);
          if (safeValue === value) return match;
          if (quote === undefined) return `${prefix}${safeValue}`;
          return `${prefix}${quote}${safeValue}${closing ? quote : ''}`;
        }
        // Short quoted strings under generic keys are prose, not
        // credentials. Empty quoted values stay empty, but any nonempty
        // value under a strong credential name masks at any length.
        if (quoted !== undefined && value.length < 8) {
          if (value.length === 0 || !STRONG_CREDENTIAL_KEY.test(prefix)) return match;
        }
        // Known counter/expiry shapes keep digit values readable.
        if (isDigitTokenCounter(prefix, value)) {
          return match;
        }
        // Short bare values mask only after strong credential keys (a short
        // malformed-JSON password still masks); generic keys and benign
        // status/scheme words (SECRET=unset, Bearer) keep prose readable.
        if (
          bare !== undefined &&
          value.length < 8 &&
          (!STRONG_CREDENTIAL_KEY.test(prefix) ||
            /^(?:bearer|basic|unset|missing|none|null|false|true|off|on|empty|absent|unknown)$/i.test(
              value,
            ))
        ) {
          return match;
        }
        // Quoted values keep quotes; bare assignments do not. Unterminated
        // quotes mask to end of input with no invented closing quote.
        if (quote === undefined) return `${prefix}${REDACTED}`;
        return closing ? `${prefix}${quote}${REDACTED}${quote}` : `${prefix}${quote}${REDACTED}`;
      },
    );
  if (options.maskAllAssignments) {
    output = output.replace(
      ENV_ASSIGNMENT_PATTERN,
      (
        match,
        prefix: string,
        _quote: string | undefined,
        quoted: string | undefined,
        _closing: string | undefined,
        bare: string | undefined,
      ) => {
        const value = quoted ?? bare ?? '';
        return value.trim() ? `${prefix}${REDACTED}` : match;
      },
    );
    // Bare hex secrets are invisible above; scoped to credential reads so SHAs survive.
    // Only contiguous hex runs mask: split values can stay partly visible (deliberate).
    output = output.replace(/(?<![0-9A-Fa-f])(?:0[xX])?[0-9a-fA-F]{32,}(?![0-9A-Fa-f])/g, REDACTED);
  }
  return maskUrlPasswords(output);
}

/**
 * Credential field names mirroring the assignment pattern: a custom-shaped
 * secret under `password` matches no value pattern or configured list.
 */
const CREDENTIAL_FIELD_PATTERN =
  /(?:api[-_]?key|apikey|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|token|password|passwd|pwd|authorization|private[-_]?key|credential|otp)/i;
/** Metadata names describe a token rather than being one (`token_type`). */
const TOKEN_METADATA_FIELD_PATTERN =
  /(?:_type|_endpoint_auth_method|_endpoint|_uri|_url|_supported)$/;

function toSnakeKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export function isTokenMetadataName(name: string): boolean {
  // Only the complete final identifier decides, anchored at its end: a
  // fragment match would exempt `token_endpoint_client_secret` (which ends
  // in `_secret`) merely for containing `_endpoint` mid-name.
  const ident = (toSnakeKey(name).match(/[a-z0-9_]+/g) ?? []).at(-1) ?? '';
  return TOKEN_METADATA_FIELD_PATTERN.test(ident);
}

/** True for plain JSON-shaped records whose entries own calculation may preserve identity. */
function isPlainRecord(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isCredentialField(key: string): boolean {
  const snake = toSnakeKey(key);
  return CREDENTIAL_FIELD_PATTERN.test(snake) && !isTokenMetadataName(snake);
}

/** True when a digit string is itself a configured secret (same length floor as redactText). */
function containsConfiguredSecret(value: string, options: RedactionOptions): boolean {
  return (options.secrets ?? []).some(
    (secret) => typeof secret === 'string' && secret.length >= 6 && value.includes(secret),
  );
}

/** Own enumerable data property even for '__proto__' keys: plain assignment hits the setter and drops or re-prototypes. */
export function setOwnEntry(t: Record<string, unknown>, k: string, v: unknown): void {
  Object.defineProperty(t, k, { value: v, enumerable: true, writable: true, configurable: true });
}

/** Masks a whole credential-field subtree; containers keep their shape. */
function redactCredentialValue(key: string, value: unknown, options: RedactionOptions): unknown {
  if (typeof value === 'string') {
    // Configured digit secrets stay masked; the counter exception is only for unconfigured values.
    if (containsConfiguredSecret(value, options)) return REDACTED;
    if (value === '' || isDigitTokenCounter(key, value)) return value;
    return REDACTED;
  }
  if (typeof value === 'number') {
    if (containsConfiguredSecret(String(value), options)) return REDACTED;
    return isDigitTokenCounter(key, value) ? value : REDACTED;
  }
  if (Array.isArray(value)) {
    const mapped = value.map((item) => redactCredentialValue(key, item, options));
    // Identity is preserved only for opt-in read copies when nothing
    // masked, so unchanged stored rows can be reused as-is.
    return options.preserveIdentity && mapped.every((item, index) => item === value[index])
      ? value
      : mapped;
  }
  if (value && typeof value === 'object') {
    // Credential status carries through nested containers; the innermost
    // key still decides counter exceptions for later sibling fields.
    const result: Record<string, unknown> = {};
    let changed = false;
    for (const [childKey, item] of Object.entries(value as Record<string, unknown>)) {
      const redacted = redactCredentialValue(childKey, item, options);
      setOwnEntry(result, childKey, redacted);
      if (redacted !== item) changed = true;
    }
    return options.preserveIdentity && !changed && isPlainRecord(value) ? value : result;
  }
  return value;
}

/**
 * Redacts every string in a JSON-like structure. Strings run through the
 * text patterns; values under credential-named fields mask whole; numeric
 * token counters keep the text path's exception. With
 * `preserveIdentity`, unchanged plain containers keep their identity so
 * stored-row copies can reuse them; live callers keep copy semantics.
 */
export function redactDeep<T>(value: T, options: RedactionOptions = {}): T {
  if (typeof value === 'string') {
    return redactText(value, options) as unknown as T;
  }
  if (Array.isArray(value)) {
    const mapped = value.map((item) => redactDeep(item, options));
    return (options.preserveIdentity && mapped.every((item, index) => item === value[index])
      ? value
      : mapped) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    let changed = false;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      let redactedItem: unknown;
      if (isCredentialField(key)) {
        redactedItem = redactCredentialValue(key, item, options);
      } else {
        const inner = redactDeep(item, options);
        // Structured metadata values get URL-password masking too; clean
        // endpoint URLs pass through unchanged.
        redactedItem =
          isTokenMetadataName(key) && typeof inner === 'string' ? maskUrlPasswords(inner) : inner;
      }
      setOwnEntry(result, key, redactedItem);
      if (redactedItem !== item) changed = true;
    }
    return (options.preserveIdentity && !changed && isPlainRecord(value)
      ? value
      : result) as unknown as T;
  }
  return value;
}

/** Tools whose output is the user explicitly reading a file; exempt unless credential-shaped. */
export const REDACTION_EXEMPT_TOOLS: ReadonlySet<string> = new Set(['read_file']);

/** Credential file names; explicit reads of these lose the exemption. */
export function isCredentialPath(filePath: string): boolean {
  const segments = filePath.split(/[\\/]/);
  const name = (segments[segments.length - 1] as string).toLowerCase();
  if (name === '.env.example') return false;
  return (
    name === '.env' ||
    name === '.envrc' ||
    name.startsWith('.env.') ||
    name.endsWith('.pem') ||
    name.endsWith('.key') ||
    name.endsWith('.p12') ||
    name.endsWith('.pfx') ||
    name.endsWith('.gpg') ||
    name.endsWith('.pgp') ||
    name.endsWith('.asc') ||
    name === 'key' ||
    name === 'private' ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) ||
    name.includes('credential') ||
    /(^|[^a-z])secrets?([^a-z]|$)/.test(name)
  );
}
