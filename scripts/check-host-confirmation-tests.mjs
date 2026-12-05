import { readFileSync } from 'node:fs';
import path from 'node:path';
import { insideGate } from './gate-dir.mjs';
import { vitestResults } from './gate-compare.mjs';

const app = 'tests/app/actionConfirmation.test.ts';
const host = 'tests/host/hostConfirmation.test.ts';
const lifecycle = 'tests/host/hostLifecycle.test.ts';
const files = 'tests/host/hostFiles.test.ts';
const required = [
  [app, 'both peers discover the hosted confirmation policy'],
  [host, 'public confirmation commits and refuses a receipt from another install'],
  [host, 'one outside Undo reverses one portfolio import'],
  [host, 'outside detach before accept writes nothing'],
  [host, 'outside detach after accept commits once'],
  [lifecycle, 'host close drains an admitted edit that has not reached the Store (#1739)'],
  [files, 'outside file reads require a scoped one-use selection'],
  [files, 'one approved attachment carries exact bytes'],
  [files, 'a typed path stages caller bytes and reports filesystem errors'],
];

const dir = insideGate(process.env.PUNCHLIST_GATE_DIR);
const report = process.argv[2] ?? (dir && path.join(dir, 'vitest.json'));
if (!report) {
  console.error('Give a Vitest report path or set PUNCHLIST_GATE_DIR.');
  process.exit(2);
}
const results = vitestResults(JSON.parse(readFileSync(report, 'utf8')));
for (const [file, name] of required) {
  if (results.some(({ file: path, fullName, status }) => path === file && fullName === name && status === 'passed')) {
    continue;
  }
  process.stderr.write(`Missing passing host test: ${file} > ${name}\n`);
  process.exitCode = 1;
}
