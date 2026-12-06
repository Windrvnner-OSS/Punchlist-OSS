import { readFileSync } from 'node:fs';
import path from 'node:path';
import { insideGate } from './gate-dir.mjs';
import { vitestResults } from './gate-compare.mjs';
import { required } from './host-confirmation-tests.mjs';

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
