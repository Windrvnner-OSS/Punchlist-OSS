// @vitest-environment node
// The goal of the separation: nothing outside src/ui and src/shell reaches for a browser global (#1240).
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const LAYERS = ['src/app', 'src/backend', 'src/domain', 'src/ports'];
// A browser global used as a value: a member of `window`, `document`, `location` or `navigator`, a `typeof` check of
// one, one reached through `globalThis`, `localStorage`, or either animation-frame function.
const GLOBALS = new RegExp([
  String.raw`(?<![\w$.])(?:window|document|location|navigator)\.`,
  String.raw`\btypeof\s+(?:window|document|location|navigator)\b`,
  String.raw`\bglobalThis\.(?:window|document|location|navigator|localStorage)\b`,
  String.raw`\blocalStorage\b`,
  String.raw`\b(?:request|cancel)AnimationFrame\b`,
].join('|'));
/** a backend variable that is a record named `document`, not the browser's */
const LOCAL_NAMED_DOCUMENT = [
  'src/backend/documents.ts',
  'if (document.name && !isGone(sight, id)) out.set(id, document);',
];

/** The code on a line: no comment lines, no trailing comment, no text between quotes, but the code inside `${...}`. */
const codeOf = (line: string) => (/^\s*(\/\*|\*|\/\/)/.test(line) ? ''
  : line
    .replace(/`(?:\\.|[^`\\])*`/g, (template) => [...template.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(' '))
    .replace(/(['"])(?:\\.|(?!\1).)*\1/g, '')
    .replace(/\/\/.*$/, ''));

const isLocalNamedDocument = (at: string, line: string) => at.startsWith(LOCAL_NAMED_DOCUMENT[0])
  && line.trim() === LOCAL_NAMED_DOCUMENT[1];

function sourcesIn(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesIn(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

it('no file in app, backend, domain or ports reads a browser global', () => {
  const offending = LAYERS.flatMap(sourcesIn)
    .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n')
      .map((line, index) => ({ at: `${file}:${index + 1}`, line }))
      .filter(({ at, line }) => GLOBALS.test(codeOf(line)) && !isLocalNamedDocument(at, line))
      .map(({ at, line }) => `${at}  ${line.trim()}`));
  expect(offending).toEqual([]);
});
