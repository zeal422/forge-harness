/**
 * Extracts executable contents of command substitutions embedded in an
 * expansion remainder, dequoted, for detection. The dequoter is passed
 * in to avoid a module cycle. Split out of bash-dequote.ts for size.
 */

import { COMMAND_INTRODUCING_WORDS } from './bash-words';

/**
 * Extracts executable contents of command substitutions embedded in an
 * expansion remainder (`$(cat .env)`, backticks), dequoted, for
 * detection. Other remainder text (patterns, offsets) is dropped: the
 * expansion value derives from the variable, so keeping it would only
 * glue operator characters onto whatever follows the expansion.
 */

export function extractEmbeddedCommands(
  text: string,
  quotedSpans: Array<[number, number]> | undefined,
  stripFn: (command: string, spans?: Array<[number, number]>) => string,
): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (
      (text[i] === '$' && text[i + 1] === '(') ||
      ((text[i] === '<' || text[i] === '>') && text[i + 1] === '(')
    ) {
      // The close scan is quote-aware: a quoted or escaped `)` (`$(printf
      // ')'; cat .env)`) must not end the substitution early and hide the
      // commands after it. A `$(` inside double quotes nests a new context.
      let depth = 1;
      let caseDepth = 0;
      let currentWord = '';
      // Whether the next word starts in command position. Blanks never
      // move the boundary, so `; case`, `$( case`, and a tab before
      // `case` all keep the separator/opener/start boundary intact.
      let atCommandBoundary = true;
      let wordStartAtBoundary = false;
      let prevSignificant: string | null = null;
      const recentWords: Array<{ word: string; inBoundary: boolean }> = [];
      // A body brace is still expected after `function NAME` or `coproc`.
      // Function names may contain punctuation (`foo-bar`), which the
      // alphanumeric word scan sees as several chunks, so the pending
      // state survives chunk completions until a separator or the brace.
      let pendingFunctionName = false;
      let braceBodyPending = false;
      const quoteStack: Array<string | null> = [null];
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const char = text[j]!;
        const quote = quoteStack[quoteStack.length - 1] ?? null;
        if (quote === "'" || quote === "$'") {
          // Inside `$'…'` a backslash escapes the next character, so an
          // escaped quote (`$'\''`) does not end the ANSI-C string.
          if (quote === "$'" && char === '\\' && j + 1 < text.length) {
            j += 2;
            continue;
          }
          if (char === "'") quoteStack[quoteStack.length - 1] = null;
          j += 1;
          continue;
        }
        if (quote === '"') {
          if (char === '\\' && j + 1 < text.length) {
            j += 2;
            continue;
          }
          if (char === '"') quoteStack[quoteStack.length - 1] = null;
          else if (char === '$' && text[j + 1] === '(') {
            depth += 1;
            quoteStack.push(null);
            j += 2;
            continue;
          }
          j += 1;
          continue;
        }
        if (char === '\\' && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (char === "'" || char === '"') {
          quoteStack[quoteStack.length - 1] = char === "'" && text[j - 1] === '$' ? "$'" : char;
          j += 1;
          continue;
        }
        if (/[A-Za-z0-9_]/.test(char)) {
          if (currentWord === '') wordStartAtBoundary = atCommandBoundary;
          currentWord += char;
        } else {
          const wordDone = currentWord;
          currentWord = '';
          // Only a `case`/`esac` in command position drives case nesting;
          // the same word as an ordinary argument (`echo esac`) does not.
          if (wordDone === 'case' && wordStartAtBoundary) caseDepth += 1;
          else if (wordDone === 'esac' && char !== ')' && caseDepth > 0 && wordStartAtBoundary) {
            caseDepth -= 1;
          }
          if (wordDone !== '') {
            recentWords.push({ word: wordDone, inBoundary: wordStartAtBoundary });
            if (recentWords.length > 2) recentWords.shift();
            if (wordStartAtBoundary && wordDone === 'function') pendingFunctionName = true;
            else if (wordStartAtBoundary && wordDone === 'coproc') braceBodyPending = true;
            else if (pendingFunctionName) {
              pendingFunctionName = false;
              braceBodyPending = true;
            }
          }
          if (char === ';' || char === '|' || char === '&' || char === '\n' || char === '(') {
            atCommandBoundary = true;
            pendingFunctionName = false;
            braceBodyPending = false;
          } else if (char === ')') {
            atCommandBoundary = false;
            pendingFunctionName = false;
            braceBodyPending = false;
          } else if (wordDone !== '') {
            atCommandBoundary = wordStartAtBoundary && COMMAND_INTRODUCING_WORDS.has(wordDone);
          } else if (char === '{' || char === '!') {
            // A brace group or negation keeps the boundary it appears at;
            // a body brace opens one: after `foo()`, after the name in
            // `function foo {`, and after `coproc` or its name. Brace
            // expansion text (`echo {a,b}`) sits off-boundary already.
            const prevWord = recentWords[recentWords.length - 1];
            const prevPrevWord = recentWords[recentWords.length - 2];
            atCommandBoundary =
              atCommandBoundary ||
              (char === '{' &&
                (prevSignificant === ')' ||
                  braceBodyPending ||
                  (prevPrevWord?.word === 'function' && prevPrevWord.inBoundary) ||
                  (prevWord?.word === 'coproc' && prevWord.inBoundary) ||
                  (prevPrevWord?.word === 'coproc' && prevPrevWord.inBoundary)));
            if (char === '{') {
              pendingFunctionName = false;
              braceBodyPending = false;
            }
          }
          if (char !== ' ' && char !== '\t' && char !== '\r') prevSignificant = char;
          if (char === '(') {
            depth += 1;
            quoteStack.push(null);
          } else if (char === ')') {
            // A case pattern close does not end the substitution.
            if (caseDepth > 0 && wordDone !== 'esac') {
              // Ordinary character inside the substitution.
            } else {
              if (wordDone === 'esac' && caseDepth > 0) caseDepth -= 1;
              depth -= 1;
              if (depth === 0) break;
              quoteStack.pop();
            }
          }
        }
        j += 1;
      }
      const segmentSpans: Array<[number, number]> = [];
      const stripped = stripFn(text.slice(i + 2, j), segmentSpans);
      if (quotedSpans) {
        for (const [s, e] of segmentSpans)
          quotedSpans.push([s + out.length + 1, e + out.length + 1]);
      }
      out += ` ${stripped} `;
      i = j + 1;
      continue;
    }
    if (text[i] === '`') {
      const close = text.indexOf('`', i + 1);
      if (close === -1) break;
      const segmentSpans: Array<[number, number]> = [];
      const stripped = stripFn(text.slice(i + 1, close), segmentSpans);
      if (quotedSpans) {
        for (const [s, e] of segmentSpans)
          quotedSpans.push([s + out.length + 1, e + out.length + 1]);
      }
      out += ` ${stripped} `;
      i = close + 1;
      continue;
    }
    i += 1;
  }
  return out;
}

/**
 * Splits a compound command into subcommands on `&&`, `||`, `;`, `|`, `&` and
 * newlines, respecting quoting. Command substitutions are not parsed, so a
 * split inside `$(...)` or backticks can produce conservative garbage parts;
 * classification falls back to "execute" for those, which is the safe
 * direction.
 */
