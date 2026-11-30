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

/** The end of a quoted text or regular expression opened by the character at `from`, or the end of its line. */
function quotedEnd(source: string, from: number, isRegex: boolean, lineEnd: number): number {
  let inClass = false;
  for (let at = from + 1; at < lineEnd; at++) {
    if (source[at] === '\\') at++;
    else if (isRegex && source[at] === '[') inClass = true;
    else if (isRegex && source[at] === ']') inClass = false;
    else if (source[at] === source[from] && !inClass) return at + 1;
  }
  return lineEnd;
}

/** The end (exclusive) of the quoted text, comment or regular expression starting at `from`, or `from` if none does. */
function textEnd(source: string, from: number, previous: string): number {
  const newline = source.indexOf('\n', from);
  const lineEnd = newline < 0 ? source.length : newline;
  if (source.startsWith('//', from)) return lineEnd;
  const blockEnd = source.indexOf('*/', from + 2);
  if (source.startsWith('/*', from)) return blockEnd < 0 ? source.length : blockEnd + 2;
  const isRegex = source[from] === '/' && BEFORE_REGEX.includes(previous);
  if (source[from] !== '"' && source[from] !== "'" && !isRegex) return from;
  return quotedEnd(source, from, isRegex, lineEnd);
}

/** `globalThis["window"]` is `globalThis.window`: its quoted name is code. */
const unquotedMembers = (source: string) => source
  .replace(/\bglobalThis[ \t]*\[[ \t]*(["'])(\w+)\1[ \t]*\]/g, 'globalThis.$2');

interface Scan {
  source: string;
  out: string[];
  /** the open templates and `${...}` expressions, innermost last; the file's own code is the first */
  frames: Array<'template' | { braces: number }>;
  previous: string;
}

/** Inside a template's text: blank it, and open a frame at `${`. Returns how many characters it took. */
function templateText(scan: Scan, at: number): number {
  const { source } = scan;
  const opensCode = source.startsWith('${', at);
  const width = source[at] === '\\' || opensCode ? 2 : 1;
  if (source[at] === '`') scan.frames.pop();
  if (opensCode) scan.frames.push({ braces: 0 });
  scan.out.push(blanked(source.slice(at, at + width)));
  return width;
}

/** In code: blank what is not code, track the frames, keep the rest. Returns how many characters it took. */
function codeText(scan: Scan, at: number, frame: { braces: number }): number {
  const char = scan.source[at];
  const end = textEnd(scan.source, at, scan.previous);
  if (end > at) {
    scan.out.push(blanked(scan.source.slice(at, end)));
    return end - at;
  }
  if (char === '`') {
    scan.frames.push('template');
    scan.out.push(' ');
    return 1;
  }
  if (char === '}' && frame.braces === 0 && scan.frames.length > 1) {
    scan.frames.pop();
    scan.out.push(' ');
    return 1;
  }
  if (char === '{') frame.braces++;
  if (char === '}') frame.braces--;
  scan.out.push(char);
  if (!/\s/.test(char)) scan.previous = char;
  return 1;
}

/** Blank out the text of comments, strings and regular expressions; keep the code, including `${...}` in templates. */
function codeOnly(code: string): string {
  const scan: Scan = { source: unquotedMembers(code), out: [], frames: [{ braces: 0 }], previous: '(' };
  for (let at = 0; at < scan.source.length;) {
    const frame = scan.frames[scan.frames.length - 1];
    at += frame === 'template' ? templateText(scan, at) : codeText(scan, at, frame);
  }
  return scan.out.join('');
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
