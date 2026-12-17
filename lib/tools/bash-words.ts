/**
 * Shell-word tokenization for detection: quote-aware splitting with a
 * substitution context stack, and fragment expansion at substitution
 * openers. Split out of bash-subjects.ts so each module stays in budget.
 */

/**
 * Splits a raw subcommand into shell words, keeping quoted spans (single,
 * double, and ANSI-C `$'…'`) inside one token and emitting unquoted
 * separators as their own tokens. Substitutions inside double quotes
 * start fresh tokens, with a context stack restoring the outer double
 * quote at the matching close, so text after the substitution stays
 * quoted. Newlines are separators, comments run to end of line, and
 * redirect ampersands (`2>&1`, `&>file`) stay glued to their token.
 */
// Shell keywords and prefixes after which the next word is in command
// position. A keyword only introduces a command when it itself sits in
// command position, so `echo then case` keeps `case` an argument while
// `if true; then case` starts a case construct.
export const COMMAND_INTRODUCING_WORDS = new Set([
  'then',
  'do',
  'else',
  'elif',
  'if',
  'while',
  'until',
  'time',
  '{',
  '!',
]);

export function splitShellWords(text: string): string[] {
  const tokens: string[] = [];
  let prevTokenIntroducesCommand = false;
  const recentWords: Array<{ word: string; inCommandPosition: boolean }> = [];
  let current = '';
  let quote: string | null = null;
  let inComment = false;
  const contexts: Array<{
    kind: 'double' | 'subst' | 'backtick';
    depth: number;
    caseDepth: number;
    fresh: boolean;
  }> = [];
  const flush = () => {
    if (current) {
      // Track case constructs inside a substitution frame so a pattern
      // close paren (`x)`) is not mistaken for the substitution close.
      const trimmed = current.trim().replace(/^\$\(|^<\(|^`|^\(+/, '');
      const prevToken = tokens[tokens.length - 1];
      const atCommandStart =
        prevTokenIntroducesCommand ||
        prevToken === undefined ||
        isSeparatorToken(prevToken) ||
        prevToken.endsWith('(') ||
        prevToken === '"';
      let frame: (typeof contexts)[number] | undefined;
      for (let c = contexts.length - 1; c >= 0; c -= 1) {
        if (contexts[c]!.kind === 'subst') {
          frame = contexts[c];
          break;
        }
      }
      // The first token inside a substitution is in command position even
      // when the flushed prefix token before the opener (`"${X#`) does
      // not itself look like a boundary.
      const wordInCommandPosition = atCommandStart || frame?.fresh === true;
      if (frame) {
        if ((trimmed === 'case' || trimmed === 'esac') && wordInCommandPosition) {
          if (trimmed === 'case') frame.caseDepth += 1;
          else if (frame.caseDepth > 0) frame.caseDepth -= 1;
        }
        frame.fresh = false;
      }
      // A body brace opens a command position even though the preceding
      // tokens are a definition name or coproc name: `foo() {`,
      // `function foo {`, `coproc {`, and `coproc MY {`.
      const prevWord = recentWords[recentWords.length - 1];
      const prevPrevWord = recentWords[recentWords.length - 2];
      const braceOpensBody =
        trimmed === '{' &&
        (prevToken?.endsWith(')') === true ||
          (prevPrevWord?.word === 'function' && prevPrevWord.inCommandPosition) ||
          (prevWord?.word === 'coproc' && prevWord.inCommandPosition) ||
          (prevPrevWord?.word === 'coproc' && prevPrevWord.inCommandPosition));
      prevTokenIntroducesCommand =
        (wordInCommandPosition || braceOpensBody) && COMMAND_INTRODUCING_WORDS.has(trimmed);
      recentWords.push({ word: trimmed, inCommandPosition: wordInCommandPosition });
      if (recentWords.length > 2) recentWords.shift();
      tokens.push(current);
    }
    current = '';
  };
  const restoreAfterPop = () => {
    const top = contexts[contexts.length - 1];
    quote = top?.kind === 'double' ? '"' : null;
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (inComment) {
      if (char === '\n') {
        inComment = false;
        flush();
        tokens.push(';');
      }
      continue;
    }
    if (quote === "'") {
      current += char;
      if (char === "'") quote = null;
      continue;
    }
    if (quote === "$'") {
      current += char;
      if (char === '\\' && i + 1 < text.length) {
        current += text[i + 1]!;
        i += 1;
      } else if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === '\\' && i + 1 < text.length) {
        current += char + text[i + 1]!;
        i += 1;
        continue;
      }
      if (char === '"') {
        current += char;
        if (contexts[contexts.length - 1]?.kind === 'double') contexts.pop();
        restoreAfterPop();
        continue;
      }
      if ((char === '$' && text[i + 1] === '(') || char === '`') {
        flush();
        if (char === '`') {
          contexts.push({ kind: 'backtick', depth: 0, caseDepth: 0, fresh: false });
          current = '`';
        } else {
          contexts.push({ kind: 'subst', depth: 1, caseDepth: 0, fresh: true });
          current = '$(';
          i += 1;
        }
        quote = null;
        continue;
      }
      current += char;
      continue;
    }
    if (char === '\n') {
      flush();
      tokens.push(';');
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    if (
      char === '#' &&
      (current === '' || (current.endsWith('(') && !trailingCharIsEscaped(current)))
    ) {
      inComment = true;
      continue;
    }
    if (char === '&' && text[i + 1] === '>') {
      current += char;
      continue;
    }
    if (char === ';') {
      flush();
      if (text[i + 1] === ';') {
        if (text[i + 2] === '&') {
          tokens.push(';;&');
          i += 2;
        } else {
          tokens.push(';;');
          i += 1;
        }
      } else if (text[i + 1] === '&') {
        tokens.push(';&');
        i += 1;
      } else {
        tokens.push(';');
      }
      continue;
    }
    if (char === '|' || char === '&') {
      if (char === '&' && (current.endsWith('>') || current.endsWith('<'))) {
        current += char;
        continue;
      }
      flush();
      if ((char === '&' || char === '|') && text[i + 1] === char) {
        tokens.push(char + char);
        i += 1;
      } else {
        tokens.push(char);
      }
      continue;
    }
    if (char === '\\' && i + 1 < text.length) {
      current += char + text[i + 1]!;
      i += 1;
      continue;
    }
    if (char === "'") {
      quote = current.endsWith('$') ? "$'" : "'";
      current += char;
      continue;
    }
    if (char === '"') {
      contexts.push({ kind: 'double', depth: 0, caseDepth: 0, fresh: false });
      quote = '"';
      current += char;
      continue;
    }
    if (char === '`' && contexts[contexts.length - 1]?.kind === 'backtick') {
      current += char;
      contexts.pop();
      restoreAfterPop();
      continue;
    }
    const top = contexts[contexts.length - 1];
    if (top?.kind === 'subst') {
      if (char === '(') top.depth += 1;
      else if (char === ')') {
        // A case pattern close does not end the substitution; only the
        // close after `esac` (tracked at flush time, or the current
        // token itself being `esac`) decrements the frame.
        if (top.caseDepth > 0 && current.trim() !== 'esac') {
          // Ordinary character inside the substitution.
        } else {
          if (top.caseDepth > 0) top.caseDepth -= 1;
          top.depth -= 1;
          if (top.depth === 0) {
            contexts.pop();
            restoreAfterPop();
          }
        }
      }
    }
    current += char;
  }
  flush();
  return tokens;
}

export function isSeparatorToken(token: string): boolean {
  return (
    token === '&&' ||
    token === '||' ||
    token === '|' ||
    token === '&' ||
    token === ';' ||
    token === ';;' ||
    token === ';&' ||
    token === ';;&'
  );
}

/**
 * Whether the last character of `text` was escaped by an odd number of
 * preceding backslashes, so it cannot act as a word boundary (for
 * example the space in `x\ #…` or the paren in `\(` is literal text).
 */
export function trailingCharIsEscaped(text: string): boolean {
  let backslashes = 0;
  for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

export function splitSubcommands(command: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  let inComment = false;
  let extglobDepth = 0;

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (inComment) {
      // A `#` at the start of a word begins a comment to end of line;
      // the newline itself is the usual separator.
      if (char === '\n') {
        inComment = false;
        parts.push(current);
        current = '';
      }
      continue;
    }
    if (quote) {
      current += char;
      const closing = quote === "$'" ? "'" : quote;
      if (quote === "$'" && char === '\\' && i + 1 < command.length) {
        // Inside `$'…'` a backslash escapes the next character, so an
        // escaped quote does not end the string or expose separators.
        current += command[i + 1]!;
        i += 1;
      } else if (char === closing) {
        quote = null;
      } else if (quote === '"' && char === '\\' && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char === "'" && current.endsWith('$') ? "$'" : char;
      current += char;
      continue;
    }
    if (char === '\\' && i + 1 < command.length) {
      current += char + command[i + 1]!;
      i += 1;
      continue;
    }
    if (
      char === '&' &&
      (current.endsWith('>') || current.endsWith('<') || command[i + 1] === '>')
    ) {
      // Part of a redirection (`2>&1`, `&>file`), not a separator.
      current += char;
      continue;
    }
    // Separators inside an extglob group (`@(env|secret)`) are pattern
    // text, not command separators; substitution parens still split.
    // Depth counts the group's own `(` (right after an introducer).
    const previousChar = i > 0 ? command[i - 1]! : '';
    if (
      char === '(' &&
      (extglobDepth > 0 ||
        previousChar === '@' ||
        previousChar === '+' ||
        previousChar === '*' ||
        previousChar === '?' ||
        previousChar === '!')
    ) {
      extglobDepth += 1;
      current += char;
      continue;
    }
    if (char === ')' && extglobDepth > 0) {
      extglobDepth -= 1;
      current += char;
      continue;
    }
    if (char === '\n' || (extglobDepth === 0 && (char === ';' || char === '&' || char === '|'))) {
      parts.push(current);
      current = '';
      if ((char === '&' || char === '|') && command[i + 1] === char) i += 1;
      continue;
    }
    if (
      char === '#' &&
      (current === '' ||
        (!trailingCharIsEscaped(current) &&
          (/\s/.test(current[current.length - 1]!) || current.endsWith('('))))
    ) {
      inComment = true;
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

/**
 * Splits a subject into words on whitespace and shell separators.
 * Parentheses are separators too, except inside an extglob group, whose
 * parentheses are part of the word (`.@(env)` must stay one token).
 */
export function globTokens(subject: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let extglobDepth = 0;
  let inClass = false;
  const flush = () => {
    if (current) tokens.push(current);
    current = '';
  };
  for (let i = 0; i < subject.length; i += 1) {
    const char = subject[i]!;
    if (inClass) {
      current += char;
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
      current += char;
      continue;
    }
    const previousChar = i > 0 ? subject[i - 1]! : '';
    if (
      char === '(' &&
      (extglobDepth > 0 ||
        previousChar === '@' ||
        previousChar === '+' ||
        previousChar === '*' ||
        previousChar === '?' ||
        previousChar === '!')
    ) {
      extglobDepth += 1;
      current += char;
      continue;
    }
    if (char === ')' && extglobDepth > 0) {
      extglobDepth -= 1;
      current += char;
      continue;
    }
    if (extglobDepth === 0 && /[\s|&;()<>`]/.test(char)) {
      flush();
      continue;
    }
    current += char;
  }
  flush();
  return tokens;
}
