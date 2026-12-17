/**
 * Shell-word approximation for credential detection: dequoting,
 * expansion collapsing, escape decoding, shell-wrapper re-parsing,
 * and glob matching, split out of bash-blocklist.ts so each module
 * stays within its size budget. Detection only, never execution.
 */

import { decodeAnsiCEscape } from './bash-escape';
import { extractEmbeddedCommands } from './bash-extract';

/**
 * Collapses shell quoting and simple expansions for credential detection,
 * approximating the word bash builds: quoted fragments concatenate, a
 * backslash quotes the next character, ANSI-C quoting decodes escapes,
 * parameter defaults contribute their word, plain variables contribute
 * nothing detectable, and backslash-newline joins the line. Single-quoted
 * text stays literal, matching bash; interpreters that decode escapes get
 * a separate decoded pass in isBlockedCommand. Detection only.
 */
export function stripShellQuoting(
  command: string,
  quotedSpans?: Array<[number, number]>,
  initialDouble = false,
): string {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = initialDouble;
  // Substitutions opened inside double quotes reset quote state (their
  // inner quotes are their own); frames restore the outer state at the
  // matching close paren, tracked by depth.
  const substitutionFrames: Array<{
    single: boolean;
    double: boolean;
    depth: number;
    backtick: boolean;
    caseDepth: number;
    suspended: number;
  }> = [];
  // Output ranges that originated inside quotes or escaped chars, so
  // callers can tell quoted glob characters from active patterns.
  const quoteSpanStack: number[] = [];
  if (initialDouble && quotedSpans) quoteSpanStack.push(0);
  const closeQuoteSpan = () => {
    const start = quoteSpanStack.pop();
    if (quotedSpans && start !== undefined) quotedSpans.push([start, out.length]);
  };
  const appendWithSpans = (text: string, spans: Array<[number, number]>) => {
    const offset = out.length;
    out += text;
    if (quotedSpans) for (const [s, e] of spans) quotedSpans.push([s + offset, e + offset]);
  };
  // Substitution interiors execute as shell code, so an outer quoted
  // span is suspended across them and resumed at the matching close.
  const suspendQuoteSpans = (): number => {
    const count = quoteSpanStack.length;
    if (quotedSpans) {
      while (quoteSpanStack.length > 0) {
        const start = quoteSpanStack.pop()!;
        quotedSpans.push([start, out.length]);
      }
    } else {
      quoteSpanStack.length = 0;
    }
    return count;
  };
  const resumeQuoteSpans = (count: number) => {
    if (!quotedSpans) return;
    for (let i = 0; i < count; i += 1) quoteSpanStack.push(out.length);
  };
  while (i < command.length) {
    const char = command[i]!;
    if (inSingle) {
      // Single-quoted text is literal in bash, backslashes included.
      if (char === "'") {
        inSingle = false;
        closeQuoteSpan();
      } else out += char;
      i += 1;
      continue;
    }
    if (!inDouble && char === '$' && (command[i + 1] === "'" || command[i + 1] === '"')) {
      const quote = command[i + 1]!;
      const spanStart = out.length;
      i += 2;
      while (i < command.length && command[i] !== quote) {
        if (command[i] === '\\' && i + 1 < command.length) {
          if (quote === "'") {
            const [decoded, next] = decodeAnsiCEscape(command, i);
            out += decoded;
            i = next;
          } else {
            out += command[i + 1];
            i += 2;
          }
          continue;
        }
        out += command[i];
        i += 1;
      }
      if (quotedSpans) quotedSpans.push([spanStart, out.length]);
      i += 1;
      continue;
    }
    if (char === '$' && command[i + 1] === '{') {
      // Find the matching close, counting nested expansions so a default
      // word that itself expands (`${X:-${Y:-.env}}`) stays intact. The
      // scan is quote-aware with a context per paren level: a `}` inside
      // quotes or inside `$(...)` does not close the expansion.
      let depth = 1;
      let close = -1;
      const braceContexts: Array<string | null> = [null];
      for (let j = i + 2; j < command.length; j += 1) {
        const scanChar = command[j]!;
        const scanQuote = braceContexts[braceContexts.length - 1]!;
        if (scanQuote === "'") {
          if (scanChar === "'") braceContexts[braceContexts.length - 1] = null;
          continue;
        }
        if (scanQuote === "$'") {
          if (scanChar === '\\') j += 1;
          else if (scanChar === "'") braceContexts[braceContexts.length - 1] = null;
          continue;
        }
        if (scanQuote === '"') {
          if (scanChar === '\\') j += 1;
          else if (scanChar === '"') braceContexts[braceContexts.length - 1] = null;
          else if (scanChar === '$' && command[j + 1] === '(') {
            braceContexts.push(null);
            j += 1;
          }
          continue;
        }
        if (scanChar === '\\') {
          j += 1;
          continue;
        }
        if (scanChar === "'" || scanChar === '"') {
          braceContexts[braceContexts.length - 1] =
            scanChar === "'" && command[j - 1] === '$' ? "$'" : scanChar;
          continue;
        }
        if (scanChar === '$' && command[j + 1] === '{') {
          if (braceContexts.length === 1) depth += 1;
          j += 1;
          continue;
        }
        if (scanChar === '(') {
          braceContexts.push(null);
          continue;
        }
        if (scanChar === ')') {
          if (braceContexts.length > 1) braceContexts.pop();
          continue;
        }
        if (scanChar === '}' && braceContexts.length === 1) {
          depth -= 1;
          if (depth === 0) {
            close = j;
            break;
          }
        }
      }
      if (close === -1) {
        out += char;
        i += 1;
        continue;
      }
      const inner = command.slice(i + 2, close);
      // A default operator counts only immediately after the variable
      // name: in `${X#$(cat .env)-foo}` the `-` belongs to the trimming
      // pattern, and searching for it anywhere would take the default
      // branch and discard the embedded substitution before it.
      const defaultOperator = inner.match(
        /^(?:#?[A-Za-z_][A-Za-z0-9_]*(?:\[([^\]]*)\])?|[@*#?$!-]|\d+)(:[-+=?+]|[-+=?+])([\s\S]*)$/,
      );
      const suspendedSpans = suspendQuoteSpans();
      if (defaultOperator) {
        // Command substitutions inside an array subscript execute too.
        if (defaultOperator[1]) {
          const subSpans: Array<[number, number]> = [];
          appendWithSpans(
            extractEmbeddedCommands(defaultOperator[1], subSpans, stripShellQuoting),
            subSpans,
          );
        }
        const wordSpans: Array<[number, number]> = [];
        appendWithSpans(stripShellQuoting(defaultOperator[3]!, wordSpans, inDouble), wordSpans);
      } else if (
        !/^#?[A-Za-z_][A-Za-z0-9_]*$/.test(inner) &&
        !/^[@*#?$!-]+$/.test(inner) &&
        !/^\d+$/.test(inner)
      ) {
        // Operators other than defaults (substitution, trimming, case,
        // substring) derive their value from the variable, so the
        // expansion text itself contributes nothing detectable; but an
        // embedded command substitution such as `$(cat .env)` is real
        // executable text and stays visible. Plain variables contribute
        // nothing.
        const varName = inner.match(/^#?[A-Za-z_][A-Za-z0-9_]*/);
        const extractSpans: Array<[number, number]> = [];
        appendWithSpans(
          extractEmbeddedCommands(
            varName ? inner.slice(varName[0].length) : inner,
            extractSpans,
            stripShellQuoting,
          ),
          extractSpans,
        );
      }
      resumeQuoteSpans(suspendedSpans);
      i = close + 1;
      continue;
    }
    if (char === '$' && command[i + 1] === '(') {
      substitutionFrames.push({
        single: inSingle,
        double: inDouble,
        depth: 1,
        backtick: false,
        caseDepth: 0,
        suspended: inDouble ? suspendQuoteSpans() : 0,
      });
      inSingle = false;
      inDouble = false;
      out += '$(';
      i += 2;
      continue;
    }
    if (char === '$' && (command[i + 1] === '@' || command[i + 1] === '*')) {
      // $@ and $* expand to the positional parameters; as detection
      // text they contribute nothing (and must not eat a boundary
      // glued after them, as in `cat .env"$@"`). Escaped or
      // single-quoted dollars never reach this branch.
      i += 2;
      continue;
    }
    if (char === '$' && i + 1 < command.length && /[A-Za-z0-9_]/.test(command[i + 1]!)) {
      i += 1;
      while (i < command.length && /[A-Za-z0-9_]/.test(command[i]!)) i += 1;
      continue;
    }
    if (char === '\\') {
      const next = command[i + 1];
      if (inDouble) {
        // Inside double quotes a backslash only quotes $, `, ", \, and
        // newline; before anything else it stays literal.
        if (next !== undefined && (next === '$' || next === '`' || next === '"' || next === '\\')) {
          const spanStart = out.length;
          out += next;
          if (quotedSpans) quotedSpans.push([spanStart, out.length]);
          i += 2;
          continue;
        }
        if (next === '\n' || next === '\r') {
          i += 1;
          while (i < command.length && (command[i] === '\n' || command[i] === '\r')) i += 1;
          continue;
        }
        out += char;
        i += 1;
        continue;
      }
      if (next === undefined) {
        out += char;
        i += 1;
        continue;
      }
      if (next === '\n' || next === '\r') {
        // Line continuation: bash removes the pair and joins the word.
        i += 1;
        while (i < command.length && (command[i] === '\n' || command[i] === '\r')) i += 1;
        continue;
      }
      const topFrame = substitutionFrames[substitutionFrames.length - 1];
      if (topFrame?.backtick && next !== '$' && next !== '`' && next !== '\\') {
        // Inside old-style backticks a backslash before other characters
        // is retained (only $, `, and \ are special there).
        out += char + next;
        if (quotedSpans) quotedSpans.push([out.length - 2, out.length]);
        i += 2;
        continue;
      }
      const spanStart = out.length;
      out += next;
      if (quotedSpans) quotedSpans.push([spanStart, out.length]);
      i += 2;
      continue;
    }
    if (char === '`') {
      const topFrame = substitutionFrames[substitutionFrames.length - 1];
      if (topFrame?.backtick) {
        substitutionFrames.pop();
        inSingle = topFrame.single;
        inDouble = topFrame.double;
        resumeQuoteSpans(topFrame.suspended);
      } else {
        substitutionFrames.push({
          single: inSingle,
          double: inDouble,
          depth: 0,
          backtick: true,
          caseDepth: 0,
          suspended: inDouble ? suspendQuoteSpans() : 0,
        });
        inSingle = false;
        inDouble = false;
      }
      out += char;
      i += 1;
      continue;
    }
    if (char === "'" && !inDouble) {
      inSingle = true;
      if (quotedSpans) quoteSpanStack.push(out.length);
      i += 1;
      continue;
    }
    if (char === '"') {
      if (!inDouble && quotedSpans) quoteSpanStack.push(out.length);
      inDouble = !inDouble;
      if (!inDouble) closeQuoteSpan();
      i += 1;
      continue;
    }
    if (!inDouble && substitutionFrames.length > 0) {
      const frame = substitutionFrames[substitutionFrames.length - 1]!;
      if (!frame.backtick) {
        const trailingWord = out.match(/([A-Za-z_][A-Za-z0-9_]*)$/)?.[1];
        if (char === '(') frame.depth += 1;
        else if (char === ')') {
          // A case pattern close (`x)`) does not end the substitution;
          // only the close after `esac` (or with no case) decrements.
          if (frame.caseDepth > 0 && trailingWord !== 'esac') {
            // Ordinary character inside the substitution.
          } else {
            if (frame.caseDepth > 0) frame.caseDepth -= 1;
            frame.depth -= 1;
            if (frame.depth === 0) {
              substitutionFrames.pop();
              inSingle = frame.single;
              inDouble = frame.double;
              resumeQuoteSpans(frame.suspended);
            }
          }
        } else if (/\s/.test(char) || char === ';') {
          if (trailingWord === 'case') frame.caseDepth += 1;
          else if (trailingWord === 'esac' && frame.caseDepth > 0) frame.caseDepth -= 1;
        }
      }
    }
    out += char;
    i += 1;
  }
  while (quoteSpanStack.length > 0) closeQuoteSpan();
  return out;
}
