import { listProviderPresets } from '../providers/registry';

/**
 * Secret redaction for tool output. Bash stdout/stderr, web tool results and
 * every persisted tool result pass through here before they reach the store,
 * the transcript or the model. Explicit reads are exempt at the call site,
 * except credential-shaped files, which lose the exemption.
 */

export const REDACTED = '[redacted]';

/**
 * Credential-shaped tokens that stand on their own. Each pattern is anchored
 * to its provider's documented prefix so ordinary prose and file paths never
 * match.
 */
const VALUE_PATTERNS: RegExp[] = [
  // OpenAI / Anthropic style keys (sk-..., sk-ant-...).
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g,
  // Groq.
  /\bgsk_[A-Za-z0-9]{20,}\b/g,
  // Google API keys.
  /\bAIza[A-Za-z0-9_-]{30,}\b/g,
  // GitHub tokens (classic and fine-grained).
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // Slack tokens.
  /\bxox[bpars]-[A-Za-z0-9-]{10,}\b/g,
  // AWS access key ids.
  /\bAKIA[0-9A-Z]{16,}\b/g,
  // JWTs (three base64url segments).
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

/**
 * key=value / key: value assignments whose key names a secret. The key group
 * is preserved so the output stays readable; only the value is masked.
 *
 * Both key-side quantifiers are capped ({0,40}): real secret key names are
 * short, and an unbounded `[\w./-]*` prefix backtracks quadratically on large
 * blobs of word characters (a 120k bash capture took 22s to scan; the capped
 * form takes 23ms).
 *
 * A quoted value is scanned through its closing quote, spaces and newlines
 * included, so multi-line values cannot leak their continuation lines.
 * Escaped pairs tokenize deterministically (a backslash always consumes the
 * next character), so the lazy scan stays linear without a length cap, and
 * an unterminated quote masks to end of input instead of falling back to
 * bare-token handling.
 */
const ASSIGNMENT_PATTERN =
  /([\w./-]{0,40}(?:api[-_]?key|apikey|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|token|password|passwd|pwd|authorization|private[-_]?key)[\w-]{0,40}["']?\s*(?:=|:|=>)\s*)(?:(["'])((?:\\[\s\S]|\\$|[^\\])*?)(\2|$)|([^\s"'`]{8,}))/gi;

/**
 * Whole-line assignments for credential-shaped files. Shape patterns alone
 * miss .env entries whose keys name no known secret (`ENCRYPTION_KEY=...`,
 * `DATABASE_URL=postgres://user:pass@host`), so a credential file read masks
 * every assignment value instead. The optional digit prefix tolerates the
 * line numbers `read_file` prepends. A quoted value masks through its
 * closing quote across lines, escape-aware and without a length cap,
 * continuation lines included.
 */
const ENV_ASSIGNMENT_PATTERN =
  /((?:^|\n)(?:[ \t]*\d+[ \t]*)?(?:[ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*))(?:(["'])((?:\\[\s\S]|\\$|[^\\])*?)(\2|$)|([^\r\n]*))/g;

export interface RedactionOptions {
  /** Configured secret values (API keys, tokens) that must never leak verbatim. */
  secrets?: ReadonlyArray<string>;
  /**
   * Mask every assignment value, not only secret-shaped ones. Enabled only
   * for credential-shaped file reads, never for general tool output.
   */
  maskAllAssignments?: boolean;
}

/** Replaces every credential-shaped value in `input` with `[redacted]`. */
export function redactText(input: string, options: RedactionOptions = {}): string {
  let output = input;
  // Configured secrets first: they are exact values, and masking them before
  // the shape patterns run means a custom-shaped key cannot dodge both.
  for (const secret of options.secrets ?? []) {
    if (secret.length >= 6) {
      output = output.split(secret).join(REDACTED);
    }
  }
  for (const pattern of VALUE_PATTERNS) {
    // No capture group -> replace() passes the offset as the second callback
    // argument, so these patterns must use a plain string replacement.
    output = output.replace(pattern, REDACTED);
  }
  // Authorization-style headers: keep the scheme, drop the credential.
  output = output.replace(
    /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    (_match, scheme) => `${scheme} ${REDACTED}`,
  );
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
      // Quoted values keep the old length floor: short quoted strings are
      // prose, not credentials, and masking them would corrupt output.
      if (quoted !== undefined && value.length < 8) return match;
      // A pure-digit value is a timestamp, a count or an id in practice
      // (access_token_expires_at, max_tokens, prompt_tokens): masking it
      // corrupts output without protecting anything, because real tokens in
      // token/key position are never digit-only. Keys that name actual
      // secrets (password, secret, api key) stay masked even when the value
      // is digits only — numeric passwords are a real thing.
      if (
        /^\d+$/.test(value) &&
        /token/i.test(prefix) &&
        !/(secret|password|passwd|api[-_]?key|apikey|authorization|private[-_]?key)/i.test(prefix)
      ) {
        return match;
      }
      // A quoted JSON value keeps its quotes; a bare shell assignment does
      // not. An unterminated quote masks to end of input with no invented
      // closing quote.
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
  }
  return output;
}

/** Redacts every string in an arbitrary JSON-like structure (tool result data). */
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
      result[key] = redactDeep(item, options);
    }
    return result as unknown as T;
  }
  return value;
}

/** Tools whose output is the user explicitly reading a file; exempt unless credential-shaped. */
export const REDACTION_EXEMPT_TOOLS: ReadonlySet<string> = new Set(['read_file']);

/**
 * File names whose contents are credentials by definition. An explicit read
 * of one of these loses the exemption above, because the file's whole purpose
 * is holding secrets the transcript has no business storing.
 */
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
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) ||
    name.includes('credential') ||
    /(^|[^a-z])secrets?([^a-z]|$)/.test(name)
  );
}

/**
 * Gathers the operator's configured secret values so exact-match redaction can
 * catch custom-shaped keys the patterns cannot know about. Read-only: a store
 * is optional, and every source that fails to open is skipped.
 */
export function collectConfiguredSecrets(store?: {
  listProviderCredentials(): Array<{ providerId: string }>;
  getProviderCredential(providerId: string): unknown;
}): string[] {
  const secrets: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.length >= 6) secrets.push(value);
  };

  // Provider BYOK variables come from the preset catalog itself, so a new
  // provider's env key is covered without a second list to maintain here.
  // The registry list (not the raw catalog) so override-added metadata such
  // as the Anthropic OAuth client secret env is collected too.
  for (const preset of listProviderPresets()) {
    for (const key of preset.envKeys) push(process.env[key]);
    if (preset.oauth?.clientSecretEnv) push(process.env[preset.oauth.clientSecretEnv]);
  }
  push(process.env.FORGE_ACCESS_TOKEN);
  push(process.env.FORGE_SECRET_KEY);

  // Persisted provider credentials (apiKey / accessToken / refreshToken fields).
  if (store) {
    for (const summary of store.listProviderCredentials()) {
      const credential = store.getProviderCredential(summary.providerId) as Record<
        string,
        unknown
      > | null;
      if (credential && typeof credential === 'object') {
        for (const [key, value] of Object.entries(credential)) {
          if (/key|token|secret/i.test(key)) push(value);
        }
      }
    }
  }

  return [...new Set(secrets)];
}
