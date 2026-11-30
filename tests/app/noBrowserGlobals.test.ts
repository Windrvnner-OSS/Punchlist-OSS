// @vitest-environment node
// The goal of the separation: nothing outside src/ui and src/shell reaches for a browser global (#1240).
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const LAYERS = ['src/app', 'src/backend', 'src/domain', 'src/ports'];
// `document` is also a record's name in the backend, so only its browser members count
const DOCUMENT_MEMBERS = 'documentElement|body|head|title|cookie|activeElement|getElementById|getElementsBy\\w+|'
  + 'querySelector(?:All)?|createElement|createRange|addEventListener|removeEventListener|dispatchEvent';
const GLOBALS = new RegExp(`\\b(?:window|location|navigator)\\.|\\bdocument\\.(?:${DOCUMENT_MEMBERS})\\b`
  + '|\\blocalStorage\\b|\\brequestAnimationFrame\\b');

/** the code on a line: no comment lines, no trailing comment, no text between quotes */
const codeOf = (line: string) => (/^\s*(\/\*|\*|\/\/)/.test(line) ? ''
  : line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '').replace(/\/\/.*$/, ''));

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
      .filter(({ line }) => GLOBALS.test(codeOf(line)))
      .map(({ at, line }) => `${at}  ${line.trim()}`));
  expect(offending).toEqual([]);
});
