import { listProviderPresets } from '../providers/registry';

/**
 * Secret redaction for tool output and arguments: bash, web, and every
 * persisted tool result pass through here before store, transcript, or
 * model. Explicit reads are exempt except credential-shaped files.
 */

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

/**
 * Secret-named assignments; only the value masks. Key quantifiers are capped ({0,40}: unbounded backtracks quadratically, 22s vs 23ms on 120k).
 * Quoted values scan to their closing quote; unterminated quotes mask to end.
 */
const ASSIGNMENT_PATTERN =
  /([\w./-]{0,40}(?:api[-_]?key|apikey|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|token|password|passwd|pwd|authorization|private[-_]?key)[\w-]{0,40}["']?\s*(?:=|:|=>)\s*)(?:(["'])((?:\\[\s\S]|\\$|[^\\])*?)(\2|$)|([^\s"'`]{1,}))/gi;

/**
 * Whole-line assignments for credential-shaped files (shape patterns miss generic keys); digit, diff-marker, and comment prefixes tolerated.
 * Single leading space run and lookahead-guarded line numbers: adjacent quantifiers and digit/key splits backtracked quadratically.
 */
const ENV_ASSIGNMENT_PATTERN =
  /((?:^|\n)[ \t]*(?:\d+(?=[ \t+\-#:]|export[ \t])[ \t:]*)?(?:(?:[+\-]{1,2}[ \t]*)?(?:#+[ \t]*)?|(?:#+[ \t]*)(?:[+\-]{1,2}[ \t]*)?)(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*)(?:(["'])((?:\\[\s\S]|\\$|[^\\])*?)(\2|$)|([^\r\n]*))/g;

/**
 * True only for known token counter/expiry shapes (`max_tokens`,
 * `access_token_expires_at`); other token-named digit values are credentials.
 */
function isDigitTokenCounter(name: string, value: string | number): boolean {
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
}

/** Masks passwords in URL userinfo (`scheme://user:pass@host`, empty user allowed); segments stop at authority boundaries (`/`, `?`, `#`). */
function maskUrlPasswords(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:?#]*:)[^\s/@?#]+(@)/gi, '$1[redacted]$2');
}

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
  // Authorization-style headers: keep the scheme, drop the credential.
  output = output.replace(
    /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    (_match, scheme) => `${scheme} ${REDACTED}`,
  );
  // Keyword gate: every assignment alternative contains one of these, so clean strings skip the scan.
  if (/key|secret|token|password|passwd|pwd|authorization/i.test(output))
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
        // Short quoted strings are prose, not credentials.
        if (quoted !== undefined && value.length < 8) return match;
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
          (!/(?:password|passwd|pwd|secret|api[-_]?key|apikey|authorization|private[-_]?key|credential)/i.test(
            prefix,
          ) ||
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
  return output;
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

function isTokenMetadataName(name: string): boolean {
  // Only the complete final identifier decides, anchored at its end: a
  // fragment match would exempt `token_endpoint_client_secret` (which ends
  // in `_secret`) merely for containing `_endpoint` mid-name.
  const ident = (toSnakeKey(name).match(/[a-z0-9_]+/g) ?? []).at(-1) ?? '';
  return TOKEN_METADATA_FIELD_PATTERN.test(ident);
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
    return value.map((item) => redactCredentialValue(key, item, options));
  }
  if (value && typeof value === 'object') {
    // Credential status carries through nested containers; the innermost
    // key still decides counter exceptions for later sibling fields.
    const result: Record<string, unknown> = {};
    for (const [childKey, item] of Object.entries(value as Record<string, unknown>)) {
      result[childKey] = redactCredentialValue(childKey, item, options);
    }
    return result;
  }
  return value;
}

/**
 * Redacts every string in a JSON-like structure. Strings run through the
 * text patterns; values under credential-named fields mask whole; numeric
 * token counters keep the text path's exception.
 */
export function redactDeep<T>(value: T, options: RedactionOptions = {}): T {
  if (typeof value === 'string') {
    return redactText(value, options) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, options)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isCredentialField(key)) {
        result[key] = redactCredentialValue(key, item, options);
      } else {
        const redactedItem = redactDeep(item, options);
        // Structured metadata values get URL-password masking too; clean
        // endpoint URLs pass through unchanged.
        result[key] =
          isTokenMetadataName(key) && typeof redactedItem === 'string'
            ? maskUrlPasswords(redactedItem)
            : redactedItem;
      }
    }
    return result as unknown as T;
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

/**
 * Configured secret values for exact-match redaction. Never throws: a
 * failing source drops only itself. Observed values are retained for the
 * process lifetime, so rotated-out credentials still mask later displays.
 */
const observedConfiguredSecrets = new Set<string>();
export function collectConfiguredSecrets(store?: {
  listProviderCredentials(): Array<{ providerId: string }>;
  getProviderCredential(providerId: string): unknown;
}): string[] {
  const secrets: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.length >= 6) secrets.push(value);
  };

  try {
    // BYOK variables come from the preset catalog (registry list, so
    // override-added OAuth client secret envs are collected too).
    for (const preset of listProviderPresets()) {
      for (const key of preset.envKeys) push(process.env[key]);
      if (preset.oauth?.clientSecretEnv) push(process.env[preset.oauth.clientSecretEnv]);
    }
  } catch {
    // Catalog failure must not lose the operator env secrets below.
  }
  push(process.env.FORGE_ACCESS_TOKEN);
  push(process.env.FORGE_SECRET_KEY);

  // Persisted provider credentials (apiKey / accessToken / refreshToken fields).
  if (store) {
    try {
      for (const summary of store.listProviderCredentials()) {
        let credential: unknown;
        try {
          credential = store.getProviderCredential(summary.providerId);
        } catch {
          continue;
        }
        if (credential && typeof credential === 'object') {
          for (const [key, value] of Object.entries(credential as Record<string, unknown>)) {
            if (/key|token|secret/i.test(key)) push(value);
          }
        }
      }
    } catch {
      // Store failure keeps the env secrets collected above.
    }
  }

  for (const secret of secrets) observedConfiguredSecrets.add(secret);
  return [...observedConfiguredSecrets];
}
