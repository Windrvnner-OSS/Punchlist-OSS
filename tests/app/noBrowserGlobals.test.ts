// @vitest-environment node
// The goal of the separation: nothing outside src/ui and src/shell reaches for a browser global (#1240).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const LAYERS = ['src/app', 'src/backend', 'src/domain', 'src/ports'];
// Every name the browser provides as a global. Any use of one as an identifier counts, as a value or as a member holder
// (`window.x`, `(window as any).x`, `foo(window)`, `c ? window : null`, `typeof window`, `const w = window`).
const BROWSER_GLOBALS = [
  'window', 'document', 'location', 'navigator', 'localStorage', 'sessionStorage', 'indexedDB',
  'requestAnimationFrame', 'cancelAnimationFrame', 'globalThis', 'self',
].join('|');
// Not a use: after a dot (`a.window`), nor part of a longer name.
const GLOBAL_TOKEN = new RegExp(String.raw`(?<![\w$])(?<!\.\s*)(?<!\?\.\s*)(?:${BROWSER_GLOBALS})(?![\w$])`, 'g');
/** A property name or a declared name, not a use: `{ window: 1 }`, `document?: T`, `const document =`. */
const isName = (before: string, after: string) => (/(?:^|[{,;])\s*$/.test(before) && /^\s*\??\s*(?::|\?\()/.test(after))
  || /\b(?:const|let|var|function|class|async)\s+$/.test(before);
/** `globalThis.crypto` and `globalThis.fetch` are Node's as much as the browser's. */
const withoutNodeMembers = (code: string) => code.replace(/\bglobalThis\s*\.\s*(?:crypto|fetch)\b/g, '');
const usesBrowserGlobal = (line: string) => {
  const code = withoutNodeMembers(line);
  return [...code.matchAll(GLOBAL_TOKEN)]
    .some((found) => !isName(code.slice(0, found.index), code.slice(found.index + found[0].length)));
};
/** Backend variables that are records named `document`, not the browser's: these files, these lines, nothing else. */
const LOCAL_NAMED_DOCUMENT = [
  { file: 'src/backend/documents.ts', line: 'for (const [id, document] of docs) {' },
  { file: 'src/backend/documents.ts', line: 'if (document.name && !isGone(sight, id)) out.set(id, document);' },
  {
    file: 'src/backend/convert.ts',
    line: "return Object.assign(convert, { id: 'libreoffice', changes, sheets, workbook, edit, document, text });",
  },
];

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

const isLocalNamedDocument = (file: string, line: string) => LOCAL_NAMED_DOCUMENT
  .some((local) => local.file === file && local.line === line.trim());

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
    .filter(({ line, code: text }) => usesBrowserGlobal(text) && !isLocalNamedDocument(file, line))
    .map(({ at, line }) => `${at}  ${line.trim()}`);
};

it('no file in app, backend, domain or ports reads a browser global', () => {
  const offending = LAYERS.flatMap(sourcesIn)
    .flatMap((file) => offendingLines(file, fs.readFileSync(file, 'utf8')));
  expect(offending).toEqual([]);
});

const FLAGGED = [
  '(window as any).x', '(window as unknown as W).x', '<any>window', 'foo(window)', 'foo(a, window, b)',
  'c ? window : null', 'window || x', 'x ?? document', '[window]', '({ w: window })', 'window as any', 'self.window',
  'self.document', 'window?.x', 'window .x', 'const w = window;', 'globalThis["window"]', 'const { hash } = location;',
  'const { body } = document;', 'const x = `a ${b + `c ${window.name}`} d`;', 'typeof window',
  'cancelAnimationFrame(1);', 'sessionStorage.getItem(k)', 'indexedDB.open(n)', 'self.setTimeout(f)', 'x = self;',
  'foo(globalThis)',
];
const CLEAN = [
  '// window.x', 'const s = "window.x";', 'const r = /["window.x]/;', 'const t = `a window.b ${1 + 1} c`;',
  '/* document.x */', 'a.window.name', 'x.location.href', '({ window: 1 })', 'foo.navigator', 'a?.document',
  'type T = { document?: string; location: number };', 'const t = `${a.self}`;', 'const document = 1;',
  'globalThis.crypto.randomUUID()', 'globalThis.fetch', '{ async document(f) {} }',
];

describe('what the guard flags', () => {
  it.each(FLAGGED)('flags %s', (line) => {
    expect(offendingLines('src/app/planted.ts', line)).toHaveLength(1);
  });
  it.each(CLEAN)('does not flag %s', (line) => {
    expect(offendingLines('src/app/planted.ts', line)).toEqual([]);
  });
  it('excepts a backend record named document in its own file and line only', () => {
    const { file, line } = LOCAL_NAMED_DOCUMENT[1];
    expect(offendingLines(file, line)).toEqual([]);
    expect(offendingLines(`${file}x`, line)).toHaveLength(1);
    expect(offendingLines(file, `${line} x(window);`)).toHaveLength(1);
  });
});
