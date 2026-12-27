import { hasTool } from '../tools/registry';

/** Strips outer quotes only when the same quote character opens and closes. */
export function stripPairedOuterQuotes(text: string): string {
  return text.length >= 2 &&
    (text[0] === '"' || text[0] === "'") &&
    text[text.length - 1] === text[0]
    ? text.slice(1, -1)
    : text;
}

/**
 * Splits a comma list without breaking on commas inside parentheses,
 * brackets, or quotes, so a rule like `bash(echo a, b)` stays one item.
 * Path-style rules are the exception: literal parentheses inside a file
 * path specifier (for example `docs/foo(.md`) are ordinary characters, so
 * a comma separates items once the accumulated non-bash rule is complete
 * (ends with `)`, ignoring optional surrounding quotes) and the text
 * after the comma starts another item. Bash rules keep balanced-paren
 * grouping so commands stay whole, and non-rule lists keep depth behavior.
 */
export function splitCommaList(
  value: string,
  options?: { extraTools?: ReadonlySet<string>; allowUnknownMcpTools?: boolean },
): string[] {
  // A quote opens at an item boundary (after whitespace or an opening
  // bracket, paren, or equals), or embedded inside a bash rule, only when
  // a matching unescaped closing quote exists later.
  const opensQuote = (index: number, quote: string, current: string, depth: number): boolean => {
    const previous = index > 0 ? value[index - 1]! : '';
    const atBoundary = current.trim() === '' || previous === '' || /[\s([{=]/.test(previous);
    // Embedded quotes are bash-only: a rule-ending paren before a real next-item comma rejects.
    if (!atBoundary && ruleToolOf(current) !== 'bash') return false;
    let scanDepth = depth;
    let literalParens = false;
    for (let scan = index + 1; scan < value.length; scan += 1) {
      const scanned = value[scan]!;
      if (scanned === '\\') scan += 1;
      else if (scanned === quote) return true;
      else if (!atBoundary && !literalParens && scanned === '(') scanDepth += 1;
      else if (!atBoundary && !literalParens && scanned === ')') {
        scanDepth -= 1;
        if (scanDepth <= 0) {
          // Past whitespace, a comma starting a real next item ends the
          // rule here (apostrophe literal); otherwise paren is quoted.
          let afterParen = scan + 1;
          while (afterParen < value.length && /\s/.test(value[afterParen]!)) afterParen += 1;
          if (value[afterParen] === ',' && looksLikeNextItem(afterParen)) return false;
          literalParens = true;
        }
      }
    }
    return false;
  };
  const unquoted = (text: string): string => {
    const trimmed = text.trim();
    return trimmed.length >= 2 &&
      ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'")))
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  };
  const ruleToolOf = (text: string): string | null => {
    const match = unquoted(text).match(/^([A-Za-z][A-Za-z0-9_-]*)\s*\(/);
    return match ? match[1]! : null;
  };
  const isCompleteRule = (text: string): boolean => {
    const stripped = unquoted(text);
    // Cheap exit first: most commas land mid-rule, where the prefix cannot
    // end with ')' and the full regex scan over the prefix is wasted work.
    return stripped.endsWith(')') && /^[A-Za-z][A-Za-z0-9_-]*\s*\(.*\)$/s.test(stripped);
  };
  const looksLikeNextItem = (commaIndex: number): boolean => {
    let scan = commaIndex + 1;
    while (scan < value.length && /\s/.test(value[scan]!)) scan += 1;
    const quoteChar = value[scan] === '"' || value[scan] === "'" ? value[scan] : null;
    if (quoteChar) scan += 1;
    // Sticky matching anchors at lastIndex, so no ^ anchor (it would
    // additionally demand the start of the whole string).
    const identifier = /[A-Za-z_][A-Za-z0-9_-]*/y;
    identifier.lastIndex = scan;
    const matched = identifier.exec(value);
    if (!matched) return false;
    // The following fragment must be a recognized tool to start a new
    // item: path words like `notes` in `read_file(docs/(draft), notes)`
    // stay part of the current rule instead of splitting it.
    const recognized =
      hasTool(matched[0], options?.extraTools) ||
      (options?.allowUnknownMcpTools === true && matched[0].startsWith('mcp_'));
    if (!recognized) return false;
    // The identifier must end the item: list end (past any trailing
    // whitespace), a specifier paren (the `tool (spec)` style included),
    // a comma delimiter, or the closing quote of a quoted bare tool name.
    // Arbitrary text after whitespace belongs to the current rule, so the
    // comma in `read_file(docs/(draft), notes v2.md)` separates path
    // segments instead of starting a new rule at `notes`.
    let afterIndex = scan + matched[0].length;
    while (afterIndex < value.length && /\s/.test(value[afterIndex]!)) afterIndex += 1;
    const after = value[afterIndex];
    return after === undefined || after === '(' || after === ',' || after === quoteChar;
  };
  const items: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (quote) {
      current += char;
      if (char === '\\' && index + 1 < value.length) {
        current += value[index + 1];
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    // An escaped character is never structural outside quotes: `\(` must
    // not raise nesting depth (its real close paren would strand depth
    // and swallow the next rule), and escaped quotes/commas stay literal.
    if (char === '\\' && index + 1 < value.length) {
      current += char + value[index + 1];
      index += 1;
      continue;
    }
    if ((char === '"' || char === "'") && opensQuote(index, char, current, depth)) {
      quote = char;
      current += char;
    } else if (char === '(') {
      // Only parentheses guard commas: literal brackets in path specifiers
      // (for example docs/foo[bar.md) must not change rule boundaries, and
      // inline-list outer brackets are already stripped by the parser.
      depth += 1;
      current += char;
    } else if (char === ')') {
      depth = Math.max(0, depth - 1);
      current += char;
    } else if (char === ',') {
      const tool = ruleToolOf(current);
      const splitHere =
        tool !== null && tool !== 'bash'
          ? isCompleteRule(current) && looksLikeNextItem(index)
          : depth === 0;
      if (splitHere) {
        items.push(current);
        current = '';
        depth = 0;
      } else {
        current += char;
      }
    } else {
      current += char;
    }
  }
  items.push(current);
  return items.map((item) => stripPairedOuterQuotes(item.trim())).filter(Boolean);
}
