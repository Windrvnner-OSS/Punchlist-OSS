import { readFileSync } from 'node:fs';
import { vitestResults } from './gate-compare.mjs';

const app = 'tests/app/actionConfirmation.test.ts';
const desktop = 'tests/desktop/hostConfirmation.test.ts';
const files = 'tests/desktop/hostFiles.test.ts';
const required = [
  [app, 'both peers discover the hosted confirmation policy'],
  [desktop, 'inherited confirmation commits and refuses a stolen receipt'],
  [desktop, 'one outside Undo reverses one desktop portfolio import'],
  [desktop, 'outside detach before accept writes nothing'],
  [desktop, 'inherited detach before accept writes nothing'],
  [desktop, 'outside detach after accept commits once'],
  [desktop, 'inherited detach after accept commits once'],
  [files, 'outside file reads require a scoped one-use selection'],
  [files, 'one approved attachment carries exact bytes'],
  [files, 'a typed path stages caller bytes and reports filesystem errors'],
];

const results = vitestResults(JSON.parse(readFileSync(process.argv[2], 'utf8')));
for (const [file, name] of required) {
  if (results.some(({ file: path, fullName, status }) => path === file && fullName === name && status === 'passed')) {
    continue;
  }
  process.stderr.write(`Missing passing host test: ${file} > ${name}\n`);
  process.exitCode = 1;
}
