/**
 * Detection subjects for the credential pattern: which subcommands exist
 * in the raw command (split before dequoting, so quoted separators stay
 * inside their arguments), whether each actually invokes an
 * escape-decoding command, and which shell wrappers to re-parse. One
 * command-position scanner drives both questions, so prefixes,
 * redirections, keywords, and substitution interiors are interpreted
 * the same way everywhere. Split out of bash-dequote.ts for size.
 */

import { stripShellQuoting } from './bash-dequote';
import { decodeShellEscapes } from './bash-escape';
import { invokesDecodingCommand, wrapperInners } from './bash-launchers';
import { splitSubcommands } from './bash-words';

/**
 * A detection subject: dequoted text, the same text with quoted spans
 * masked out (for glob matching, where quoted glob characters are
 * literal), and the quoted ranges in the text.
 */
export interface CredentialSubject {
  text: string;
  masked: string;
  quoted: Array<[number, number]>;
}

/**
 * Normalizes CRLF and newlines to `; ` (the separator form the literal
 * pattern expects) while remapping quoted spans through both passes.
 */
function normalizeSubjectText(
  text: string,
  spans: Array<[number, number]>,
): { text: string; spans: Array<[number, number]> } {
  let current = text;
  let ranges = spans;
  const step = (pattern: RegExp, replacement: string) => {
    const re = new RegExp(pattern.source, 'g');
    const map: number[] = new Array(current.length + 1).fill(0);
    let out = '';
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(current)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      for (let p = last; p < start; p += 1) map[p] = out.length + (p - last);
      out += current.slice(last, start);
      for (let p = start; p < end; p += 1) map[p] = out.length;
      out += replacement;
      last = end;
    }
    const tailStart = out.length;
    out += current.slice(last);
    for (let p = last; p <= current.length; p += 1) map[p] = tailStart + (p - last);
    ranges = ranges.map(([s, e]): [number, number] => [map[s]!, map[e]!]);
    current = out;
  };
  step(/\r\n?/g, '\n');
  step(/\n/g, '; ');
  return { text: current, spans: ranges };
}

/**
 * Masks quoted spans for glob matching: quoted text is literal, so
 * glob-active characters inside it are backslash-escaped (the glob
 * translator honors that) and literal backslashes are doubled, while
 * ordinary quoted letters stay as the literal prefix they contribute
 * to a partially quoted word (`.en` + `?` still spells `.env`).
 */
function maskQuoted(text: string, quoted: Array<[number, number]>): string {
  if (quoted.length === 0) return text;
  const inQuoted = new Array<boolean>(text.length).fill(false);
  for (const [start, end] of quoted) {
    for (let i = start; i < end && i < inQuoted.length; i += 1) inQuoted[i] = true;
  }
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (
      inQuoted[i] &&
      (char === '*' ||
        char === '?' ||
        char === '[' ||
        char === '\\' ||
        char === '{' ||
        char === '}' ||
        ((char === '@' || char === '+' || char === '!') && text[i + 1] === '('))
    ) {
      out += '\\';
    }
    out += char;
  }
  return out;
}

/**
 * Detection subjects for the credential pattern: the raw command split
 * into subcommands before dequoting (so quoted separators do not become
 * fake subcommands), each part dequoted, with its escape-decoded form
 * only when the raw part invokes a decoding command, plus inner
 * commands of wrappers and evals, re-parsed level by level.
 */
export function credentialSubjectsFor(rawCommand: string): CredentialSubject[] {
  const subjects: CredentialSubject[] = [];
  const add = (text: string, quoted: Array<[number, number]>) => {
    if (!text) return;
    const masked = maskQuoted(text, quoted);
    // Dedupe on text and masked form together: a quoted copy must not
    // suppress an equivalent unquoted glob (`'.en?'` then `.en?`).
    if (subjects.some((subject) => subject.text === text && subject.masked === masked)) return;
    subjects.push({ text, masked, quoted });
  };
  let queue = splitSubcommands(rawCommand.replace(/\r\n?/g, '\n'));
  for (let level = 0; level < 64 && queue.length > 0; level += 1) {
    const nextLevel: string[] = [];
    for (const partRaw of queue) {
      const spans: Array<[number, number]> = [];
      const stripped = stripShellQuoting(partRaw, spans);
      const normalized = normalizeSubjectText(stripped, spans);
      const part = normalized.text;
      add(part, normalized.spans);
      if (invokesDecodingCommand(partRaw)) add(decodeShellEscapes(part), []);
      for (const inner of wrapperInners(partRaw)) {
        nextLevel.push(...splitSubcommands(inner.replace(/\r\n?/g, '\n')));
      }
    }
    queue = nextLevel;
  }
  return subjects;
}
