// What must never appear in commits, pull requests, issues, comments, docs, or code: AI-tool attribution trailers
// and headers, and links to AI chat sessions. A coding tool's plain "Generated with" footer is allowed: the tool's
// name, with at most a link to its product page (#729). The repository check (check-attribution.mjs) and other
// checks use this list. Patterns work as JavaScript regular expressions and as `git grep -E` (extended) patterns,
// matched ignoring case. Some are written in pieces so this file does not match its own check.
const NAMES = 'Cla' + 'ude|Anthropic|ChatGPT|Copilot|Gemini|Cursor|Sonnet|Opus|Haiku|' + 'Cod' + 'ex';
// Every path on the chat site except the product page itself: `code`, then only closing punctuation (or a slash),
// then the end of the line, a space, a tab, or a carriage return. Spelled out letter by letter because `git grep -E`
// has no lookahead. `]` is left out of the set because the two expression syntaxes escape it differently.
const CLOSING = ')>"\'/.,;:!_*';
const AFTER_PRODUCT_PAGE = ' \t\r' + CLOSING;
const NOT_PRODUCT_PAGE =
  '($|[^c]|c($|[^o])|co($|[^d])|cod($|[^e])|code[^' + AFTER_PRODUCT_PAGE + ']|code[' + CLOSING + ']+[^' +
  AFTER_PRODUCT_PAGE + '])';

const LINK_START = '(^|[^A-Za-z0-9.-])(www\\.)?';
// Undelimited headers match only the standalone form with two words after the label. Other prose is not a header.
const REQUEST_HEADER = '^[ >_*<]*(<sub>[ >_*<]*)?Requested[ -]by';
const REQUEST_HEADER_FORM = '( +\\*\\*|\\*\\*|[ \t]*:|[ \t]+[a-z]+[ \t]+[a-z]+[ \t\r]*$)';

export const AI_ATTRIBUTION_PATTERNS = [
  {
    name: 'a link to an AI chat or session site',
    pattern: LINK_START + 'claude\\.ai/' + NOT_PRODUCT_PAGE,
  },
  {
    name: 'an AI chat share link',
    pattern: LINK_START +
      '(chatgpt\\.com/(share|c|codex/tasks)/|chat\\.openai\\.com/(share|c)/|gemini\\.google\\.com/(share|app)/)',
  },
  { name: 'a hidden attribution comment', pattern: 'claude-projects-' + 'attribution' },
  { name: 'a "requested by" header', pattern: REQUEST_HEADER + REQUEST_HEADER_FORM },
  {
    name: 'an AI co-author trailer',
    pattern:
      '^[ >]*Co-Authored-By *:[^<]*\\b(' + NAMES + ')\\b',
  },
  { name: 'an AI session trailer', pattern: '^[ >]*(' + 'Cla' + 'ude|Cod' + 'ex|AI)-Session *:' },
];
const COMPILED = AI_ATTRIBUTION_PATTERNS.map(({ name, pattern }) => ({ name, regex: new RegExp(pattern, 'i') }));

/**
 * The kinds of AI attribution a text holds, by name; empty when it holds none. Each line is matched on its own, as
 * `git grep` does, so a negated character set never reaches into the next line.
 */
export function aiAttributionIn(text) {
  const lines = text.split('\n');
  return COMPILED.filter(({ regex }) => lines.some((line) => regex.test(line))).map(({ name }) => name);
}
