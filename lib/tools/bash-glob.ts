/**
 * Glob and brace expansion matching for credential detection: expands
 * brace groups in a word and fnmatches the variants against credential
 * filenames, so spellings like .en? or .{env,x} resolve to .env here.
 */

import { globTokens, trailingCharIsEscaped } from './bash-words';

const GLOB_CREDENTIAL_CANDIDATES = [
  '.env',
  '.envrc',
  '.secret',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials.json',
  // Representative names for the arbitrary-basename .pem/.key family the
  // literal pattern covers (`[^\s"']*\.(pem|key)`): a glob that can match
  // this witness can match a real credential file of that family.
  'credential.pem',
  'credential.key',
];

// Credential families anchored at the start of the basename, as leading
// dot-separated segments, mirroring the literal pattern: `.env` and
// `.secret` (plus `.envrc`) with any dot suffix, every `id_*` key name,
// and `credentials.json`. A trailing dot suffix is allowed for all of
// them, matching the literal dot boundary (`.envrc.local`, `.secret.bak`).
const ANCHORED_CREDENTIAL_SEGMENTS: string[][] = [
  ['', 'env'],
  ['', 'envrc'],
  ['', 'secret'],
  ['id_rsa'],
  ['id_dsa'],
  ['id_ecdsa'],
  ['id_ed25519'],
  ['credentials', 'json'],
];

function segmentMatches(tokenSegment: string, familySegment: string): boolean {
  if (tokenSegment.toLowerCase() === familySegment) return true;
  const regex = globToRegExp(tokenSegment);
  return regex !== null && regex.test(familySegment);
}

/**
 * Whether a matched segment is specific enough to count as spelling the
 * family segment: a literal character, or a bounded wildcard segment
 * (`???`, `[e]nv`) with no `*`. A bare or unbounded `*` segment matches
 * every family segment by construction, so `*.txt` must not count as
 * spelling `id_rsa.txt`, while `.???.local` does count as `.env.*`.
 */
function isSpecificSegment(tokenSegment: string): boolean {
  if (!tokenSegment || tokenSegment === '*') return false;
  return /[A-Za-z0-9]/.test(tokenSegment) || !tokenSegment.includes('*');
}

/**
 * Whether the basename segments could spell an anchored credential
 * family (`config/.en?` -> `.env`, `id_ed2551?` -> `id_ed25519`,
 * `.envr?.local` -> `.envrc.*`). Matching is segment-wise so a glob in a
 * later suffix segment stays covered (`.env.pro?` style spellings),
 * but at least one segment must match specifically: a bare `*` segment
 * matches every family segment, so `*.txt` must not count as spelling
 * `id_rsa.txt`. Broad tokens such as `*` still fall through to the
 * witness check in globMatchesCredential.
 */
function matchesAnchoredFamily(tokenSegments: string[]): boolean {
  for (const family of ANCHORED_CREDENTIAL_SEGMENTS) {
    if (tokenSegments.length < family.length) continue;
    let specific = false;
    let matches = true;
    for (let i = 0; i < family.length; i += 1) {
      const tokenSegment = tokenSegments[i]!;
      if (!segmentMatches(tokenSegment, family[i]!)) {
        matches = false;
        break;
      }
      // A whole-segment negation group (`!(foo)`) counts as specific
      // only for dotfile families: `.!(foo)` targets hidden credential
      // files, while a bare `!(foo)` is a generic pattern like `*`.
      const wholeNegation = /^!\(.*\)$/.test(tokenSegment);
      if (isSpecificSegment(tokenSegment) && (!wholeNegation || family[0] === '')) {
        specific = true;
      }
    }
    if (matches && specific) return true;
  }
  return false;
}

/**
 * Whether any dot-separated segment after the first could spell `pem`
 * or `key` (`*.p?m`, `certs/*.ke?`, `a.b.p?m`), including before a dot
 * suffix (`*.pem.bak`), mirroring the literal pattern. The segment must
 * match specifically, so `file.*` and `*.txt` stay allowed here.
 */
function matchesPemOrKeySegment(tokenSegments: string[]): boolean {
  for (let i = 1; i < tokenSegments.length; i += 1) {
    const segment = tokenSegments[i]!;
    if (!isSpecificSegment(segment)) continue;
    if (segmentMatches(segment, 'pem') || segmentMatches(segment, 'key')) return true;
  }
  return false;
}

/**
 * Whether a partially expanded variant could still become a credential
 * word once its remaining brace groups are substituted: remaining groups
 * are replaced by `*`, an over-approximation of every alternative, and
 * the usual candidate and segment checks run on the result.
 */
function credentialPlausibleVariant(variant: string): boolean {
  let transformed = variant;
  let previous: string;
  do {
    previous = transformed;
    transformed = transformed.replace(/\{[^{}]*\}/g, '*');
  } while (transformed !== previous);
  const transformedParts = transformed.split('/');
  const basename = transformedParts[transformedParts.length - 1]!;
  // A credential fragment in the already-expanded part (outside any
  // remaining groups, which every variant shares) keeps this variant.
  const lower = transformed.toLowerCase();
  if (['env', 'secret', 'id_', 'pem', 'key', 'credentials'].some((f) => lower.includes(f))) {
    return true;
  }
  const segments = basename.split('.');
  if (matchesAnchoredFamily(segments) || matchesPemOrKeySegment(segments)) return true;
  for (const word of basename === transformed ? [transformed] : [transformed, basename]) {
    if (!/[*?[]/.test(word)) continue;
    const regex = globToRegExp(word);
    if (regex && GLOB_CREDENTIAL_CANDIDATES.some((candidate) => regex.test(candidate))) {
      return true;
    }
  }
  return false;
}

const MAX_STORED_BRACE_VARIANTS = 64;

/**
 * Caps stored variants per expansion level, keeping credential-plausible
 * variants first so a credential alternative late in a group survives to
 * the final level instead of being truncated away by position.
 */
function storedBraceVariants(variants: string[]): string[] {
  if (variants.length <= MAX_STORED_BRACE_VARIANTS) return variants;
  const plausible = variants.filter((variant) => credentialPlausibleVariant(variant));
  const rest = variants.filter((variant) => !credentialPlausibleVariant(variant));
  return [...plausible, ...rest].slice(0, MAX_STORED_BRACE_VARIANTS);
}

/**
 * Expands brace groups (comma alternatives only) level by level. Every
 * generated variant is offered to `visit` before any storage cap applies,
 * and expansion stops as soon as `visit` returns true, so a credential
 * alternative beyond the stored cap (the 65th alternative of one group)
 * is still detected at the level where it is generated.
 */
/**
 * Alternatives for a brace sequence expression (`{e..e}`, `{1..10}`,
 * `{a..z..2}`), or null when the group is not a sequence. Generation is
 * capped; the visit callback still sees every generated alternative.
 */
function sequenceAlternatives(content: string): string[] | null {
  const match = content.match(/^([A-Za-z]|\d+)\.\.([A-Za-z]|\d+)(?:\.\.(-?\d+))?$/);
  if (!match) return null;
  const startWord = match[1]!;
  const endWord = match[2]!;
  const stepArg = match[3] === undefined ? 1 : Math.abs(Number.parseInt(match[3], 10));
  if (stepArg === 0) return null;
  const alphabetic = /^[A-Za-z]$/.test(startWord) && /^[A-Za-z]$/.test(endWord);
  const numeric = /^\d+$/.test(startWord) && /^\d+$/.test(endWord);
  if (!alphabetic && !numeric) return null;
  const alternatives: string[] = [];
  const cap = 1024;
  if (alphabetic) {
    const from = startWord.codePointAt(0)!;
    const to = endWord.codePointAt(0)!;
    const direction = to >= from ? 1 : -1;
    for (let code = from; alternatives.length < cap; code += direction * stepArg) {
      if (direction > 0 ? code > to : code < to) break;
      alternatives.push(String.fromCodePoint(code));
      if (code === to) break;
    }
  } else {
    const from = Number.parseInt(startWord, 10);
    const to = Number.parseInt(endWord, 10);
    const direction = to >= from ? 1 : -1;
    const pad =
      (startWord.length > 1 && startWord.startsWith('0')) ||
      (endWord.length > 1 && endWord.startsWith('0'));
    const width = Math.max(startWord.length, endWord.length);
    for (let value = from; alternatives.length < cap; value += direction * stepArg) {
      if (direction > 0 ? value > to : value < to) break;
      alternatives.push(pad ? String(value).padStart(width, '0') : String(value));
      if (value === to) break;
    }
  }
  return alternatives;
}

function braceExpand(word: string, visit?: (variant: string) => boolean): string[] {
  let results = [word];
  for (let iteration = 0; iteration < 8; iteration += 1) {
    let expandedAny = false;
    const next: string[] = [];
    for (const current of results) {
      let group: { start: number; end: number; alternatives: string[] } | null = null;
      for (let i = 0; i < current.length && !group; i += 1) {
        if (current[i] !== '{') continue;
        if (i > 0 && trailingCharIsEscaped(current.slice(0, i + 1))) continue;
        let depth = 1;
        const commas: number[] = [];
        for (let j = i + 1; j < current.length; j += 1) {
          if (current[j] === '\\') {
            j += 1;
            continue;
          }
          if (current[j] === '{') depth += 1;
          else if (current[j] === '}') {
            depth -= 1;
            if (depth === 0) {
              if (commas.length > 0) {
                const alternatives: string[] = [];
                let last = i + 1;
                for (const comma of commas) {
                  alternatives.push(current.slice(last, comma));
                  last = comma + 1;
                }
                alternatives.push(current.slice(last, j));
                group = { start: i, end: j, alternatives };
              } else {
                const alternatives = sequenceAlternatives(current.slice(i + 1, j));
                if (alternatives) group = { start: i, end: j, alternatives };
              }
              break;
            }
          } else if (current[j] === ',' && depth === 1) {
            commas.push(j);
          }
        }
      }
      if (!group) {
        next.push(current);
        continue;
      }
      expandedAny = true;
      for (const alternative of group.alternatives) {
        const expanded = current.slice(0, group.start) + alternative + current.slice(group.end + 1);
        if (visit?.(expanded)) return [expanded];
        next.push(expanded);
      }
    }
    results = storedBraceVariants(next);
    if (!expandedAny) break;
  }
  return results;
}

/** Splits extglob alternatives on top-level `|` inside a group. */
function splitExtglobAlternatives(inner: string): string[] {
  const alternatives: string[] = [];
  let depth = 0;
  let inClass = false;
  let last = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i]!;
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') inClass = true;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === '|' && depth === 0) {
      alternatives.push(inner.slice(last, i));
      last = i + 1;
    }
  }
  alternatives.push(inner.slice(last));
  return alternatives;
}

/**
 * Translates a glob fragment to regex source, or null when malformed.
 * Extglob groups `@(…)` (exactly one), `+(…)` (one or more, matched as
 * one here), `*(…)` (zero or more), and `?(…)` (zero or one) become
 * alternation groups; `!(…)` negation becomes a wildcard, since it can
 * match other credential names (`!(foo)` matches `env`).
 */
function globFragmentSource(pattern: string): string | null {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;
    if (char === '\\' && i + 1 < pattern.length) {
      // Backslash quotes the next character (used for masked quoted
      // glob characters): it matches itself literally.
      out += pattern[i + 1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
      continue;
    }
    if (
      (char === '@' || char === '*' || char === '+' || char === '?' || char === '!') &&
      pattern[i + 1] === '('
    ) {
      let depth = 1;
      let j = i + 2;
      while (j < pattern.length && depth > 0) {
        if (pattern[j] === '(') depth += 1;
        else if (pattern[j] === ')') depth -= 1;
        if (depth === 0) break;
        j += 1;
      }
      if (j >= pattern.length) return null;
      const translated: string[] = [];
      for (const alternative of splitExtglobAlternatives(pattern.slice(i + 2, j))) {
        const source = globFragmentSource(alternative);
        if (source === null) return null;
        translated.push(source);
      }
      const group = `(?:${translated.join('|')})`;
      // Negation matches any other name (including other credential
      // names), so it translates to a wildcard for detection.
      out += char === '!' ? '.*' : char === '*' ? `${group}*` : char === '?' ? `${group}?` : group;
      i = j;
      continue;
    }
    if (char === '*') out += '.*';
    else if (char === '?') out += '.';
    else if (char === '[') {
      let j = i + 1;
      const negate = pattern[j] === '!' || pattern[j] === '^';
      if (negate) j += 1;
      if (pattern[j] === ']') j += 1;
      while (j < pattern.length && pattern[j] !== ']') j += 1;
      if (j >= pattern.length) return null;
      const body = pattern
        .slice(i + 1 + (negate ? 1 : 0), j)
        .replace(/\\/g, '\\\\')
        .replace(/\]/g, '\\]');
      out += `[${negate ? '^' : ''}${body}]`;
      i = j;
    } else {
      out += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

/**
 * Translates one glob word to an anchored case-insensitive RegExp, or
 * null when malformed. Case-insensitivity mirrors the literal
 * credential pattern, so `.EN?` spells `.env` here.
 */
function globToRegExp(pattern: string): RegExp | null {
  const source = globFragmentSource(pattern);
  if (source === null) return null;
  try {
    return new RegExp(`^${source}$`, 'i');
  } catch {
    return null;
  }
}

/**
 * Whether any glob or brace word in the subject resolves to a credential
 * filename (`cat .en?`, `cat .{env,x}`, `cat .[e]nv`, `cat config/.en?`,
 * `cat *.p?m`). Matching runs on the whole word and on its basename, so
 * path-qualified spellings resolve like the literal pattern does.
 * Words without glob or brace characters are left to the literal
 * pattern check, except brace-expanded words whose expansion is a
 * credential basename.
 */
function isCredentialWord(expanded: string): boolean {
  const expandedParts = expanded.split('/');
  const basename = expandedParts[expandedParts.length - 1]!;
  if (GLOB_CREDENTIAL_CANDIDATES.includes(expanded.toLowerCase())) return true;
  if (GLOB_CREDENTIAL_CANDIDATES.includes(basename.toLowerCase())) return true;
  const words = basename === expanded ? [expanded] : [expanded, basename];
  for (const [wordIndex, word] of words.entries()) {
    // A bare-wildcard basename (`dir/*`) or a bare unbounded word (`*`,
    // `*.*`) matches every witness by construction and says nothing
    // specific about credentials, so the witness check skips it; the
    // segment rules below require a specific segment match, and bounded
    // forms (`????`) still run here at word index 0.
    if (!/[A-Za-z0-9]/.test(word) && (wordIndex === 1 || word.includes('*'))) continue;
    // A bare whole-word negation group is a generic pattern like `*`;
    // dotted forms (`.!(foo)`) still run and match hidden credentials.
    if (/^!\(.*\)$/.test(word)) continue;
    if (!/[*?[]/.test(word)) continue;
    const regex = globToRegExp(word);
    if (regex && GLOB_CREDENTIAL_CANDIDATES.some((candidate) => regex.test(candidate))) {
      return true;
    }
  }
  const segments = basename.split('.');
  return matchesAnchoredFamily(segments) || matchesPemOrKeySegment(segments);
}

export function globMatchesCredential(subject: string): boolean {
  for (const token of globTokens(subject)) {
    if (!/[*?[{]|[@+!]\(/.test(token)) continue;
    if (isCredentialWord(token)) return true;
    let matched = false;
    braceExpand(token, (variant) => {
      matched = isCredentialWord(variant);
      return matched;
    });
    if (matched) return true;
  }
  return false;
}
