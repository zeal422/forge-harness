/**
 * ANSI-C escape decoding for detection: the shared escape decoder and
 * the second-pass decode model for interpreters that decode escapes in
 * their own string literals. Split out of bash-dequote.ts for size.
 */

/** Decodes one ANSI-C escape at `slashIndex`; returns text and the next index. */
export function decodeAnsiCEscape(command: string, slashIndex: number): [string, number] {
  const next = command[slashIndex + 1]!;
  const simple: Record<string, string> = {
    a: '\a',
    b: '\b',
    e: '\x1b',
    E: '\x1b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
    '\\': '\\',
    "'": "'",
    '"': '"',
    '?': '?',
  };
  if (next in simple) return [simple[next]!, slashIndex + 2];
  if (next === 'x' || next === 'u' || next === 'U') {
    const max = next === 'x' ? 2 : next === 'u' ? 4 : 8;
    let hex = '';
    let i = slashIndex + 2;
    while (i < command.length && hex.length < max && /[0-9a-fA-F]/.test(command[i]!)) {
      hex += command[i];
      i += 1;
    }
    if (hex) {
      try {
        return [String.fromCodePoint(Number.parseInt(hex, 16)), i];
      } catch {
        return ['', i];
      }
    }
    return [next, slashIndex + 2];
  }
  if (/[0-7]/.test(next)) {
    let octal = '';
    let i = slashIndex + 1;
    while (i < command.length && octal.length < 3 && /[0-7]/.test(command[i]!)) {
      octal += command[i];
      i += 1;
    }
    return [String.fromCharCode(Number.parseInt(octal, 8) & 0xff), i];
  }
  return [next, slashIndex + 2];
}

/**
 * Second-pass decode model for interpreters that decode escapes in their
 * own string literals: `printf '\x2eenv'` and friends hand the literal
 * backslash sequence to the command, which decodes it. Applied only when
 * the dequoted subject actually invokes such a command, so a literal
 * single-quoted filename (`cat '\.env'`) is not over-blocked.
 */
export function decodeShellEscapes(subject: string): string {
  let out = '';
  let i = 0;
  while (i < subject.length) {
    if (subject[i] === '\\' && i + 1 < subject.length) {
      const [decoded, next] = decodeAnsiCEscape(subject, i);
      out += decoded;
      i = next;
      continue;
    }
    out += subject[i];
    i += 1;
  }
  return out;
}
