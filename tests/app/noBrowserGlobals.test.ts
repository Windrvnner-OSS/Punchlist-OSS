// @vitest-environment node
// The goal of the separation: nothing outside src/ui and src/shell reaches for a browser global (#1240).
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const LAYERS = ['src/app', 'src/backend', 'src/domain', 'src/ports'];
const NAMES = '(?:window|document|location|navigator)';
// A browser global used as a value: a member of `window`, `document`, `location` or `navigator` (also `window?.x` and
// `window .x`), a `typeof` check of one, one handed on whole (`const w = window`, which covers destructuring from it),
// one reached through `globalThis` (also `globalThis["window"]`), `localStorage`, or either animation-frame function.
const GLOBALS = new RegExp([
  String.raw`(?<![\w$.])${NAMES}\s*\??\s*\.`,
  String.raw`\btypeof\s+${NAMES}\b`,
  String.raw`(?:[^=!<>]=|=>|\breturn)\s*(?:${NAMES}|globalThis)\s*(?:[;,)\]}]|$)`,
  String.raw`\bglobalThis\s*\??\s*\.\s*(?:window|document|location|navigator|localStorage)\b`,
  String.raw`\blocalStorage\b`,
  String.raw`\b(?:request|cancel)AnimationFrame\b`,
].join('|'));
/** a backend variable that is a record named `document`, not the browser's: this file, this line, nothing else */
const LOCAL_NAMED_DOCUMENT = {
  file: 'src/backend/documents.ts',
  line: 'if (document.name && !isGone(sight, id)) out.set(id, document);',
};

/** After one of these a `/` starts a regular expression, not a division. */
const BEFORE_REGEX = '(,=:[!&|?{};+-*%<>~^';
const blanked = (text: string) => text.replace(/[^\n]/g, ' ');

/** The end (exclusive) of the quoted text, comment or regular expression starting at `from`, or `from` if none does. */
function textEnd(source: string, from: number, previous: string): number {
  const char = source[from];
  const newline = source.indexOf('\n', from);
  const lineEnd = newline < 0 ? source.length : newline;
  if (source.startsWith('//', from)) return lineEnd;
  const blockEnd = source.indexOf('*/', from + 2);
  if (source.startsWith('/*', from)) return blockEnd < 0 ? source.length : blockEnd + 2;
  const isRegex = char === '/' && BEFORE_REGEX.includes(previous);
  if (char !== '"' && char !== "'" && !isRegex) return from;
  let inClass = false;
  for (let at = from + 1; at < source.length && source[at] !== '\n'; at++) {
    if (source[at] === '\\') at++;
    else if (isRegex && source[at] === '[') inClass = true;
    else if (isRegex && source[at] === ']') inClass = false;
    else if (source[at] === char && !inClass) return at + 1;
  }
  return lineEnd;
}

/** `globalThis["window"]` is `globalThis.window`: its quoted name is code. */
const unquotedMembers = (source: string) => source
  .replace(/\bglobalThis[ \t]*\[[ \t]*(["'])(\w+)\1[ \t]*\]/g, 'globalThis.$2');

/** Blank out the text of comments, strings and regular expressions; keep the code, including `${...}` in templates. */
function codeOnly(code: string): string {
  const source = unquotedMembers(code);
  const out: string[] = [];
  const frames: Array<'template' | { braces: number }> = [{ braces: 0 }];
  let previous = '(';
  for (let i = 0; i < source.length; i++) {
    const frame = frames[frames.length - 1];
    const char = source[i];
    if (frame === 'template') {
      const width = char === '\\' ? 2 : source.startsWith('${', i) ? 2 : 1;
      if (char === '`') frames.pop();
      if (source.startsWith('${', i)) frames.push({ braces: 0 });
      out.push(blanked(source.slice(i, i + width)));
      i += width - 1;
      continue;
    }
    const end = textEnd(source, i, previous);
    if (end > i) {
      out.push(blanked(source.slice(i, end)));
      i = end - 1;
    } else if (char === '`') {
      frames.push('template');
      out.push(' ');
    } else if (char === '}' && frame.braces === 0 && frames.length > 1) {
      frames.pop();
      out.push(' ');
    } else {
      if (char === '{') frame.braces++;
      if (char === '}') frame.braces--;
      out.push(char);
      if (!/\s/.test(char)) previous = char;
    }
  }
  return out.join('');
}

const isLocalNamedDocument = (file: string, line: string) => file === LOCAL_NAMED_DOCUMENT.file
  && line.trim() === LOCAL_NAMED_DOCUMENT.line;

function sourcesIn(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesIn(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const offendingLines = (file: string, source: string) => {
  const code = codeOnly(source).split('\n');
  return source.split('\n')
    .map((line, index) => ({ at: `${file}:${index + 1}`, line, code: code[index] }))
    .filter(({ line, code: text }) => GLOBALS.test(text) && !isLocalNamedDocument(file, line))
    .map(({ at, line }) => `${at}  ${line.trim()}`);
};

it('no file in app, backend, domain or ports reads a browser global', () => {
  const offending = LAYERS.flatMap(sourcesIn)
    .flatMap((file) => offendingLines(file, fs.readFileSync(file, 'utf8')));
  expect(offending).toEqual([]);
});
