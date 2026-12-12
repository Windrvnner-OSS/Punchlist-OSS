import { readFileSync } from 'node:fs';
import path from 'node:path';
import { insideGate } from './gate-dir.mjs';
import { vitestResults } from './gate-compare.mjs';
import { missingPassingTests, required, windowsAcl } from './host-confirmation-tests.mjs';

const dir = insideGate(process.env.PUNCHLIST_GATE_DIR);
const args = process.argv.slice(2);
const report = args.find((arg) => arg !== '--windows-acl') ?? (dir && path.join(dir, 'vitest.json'));
if (!report) {
  console.error('Give a Vitest report path or set PUNCHLIST_GATE_DIR.');
  process.exit(2);
}
const results = vitestResults(JSON.parse(readFileSync(report, 'utf8')));
const requiredTests = args.includes('--windows-acl') ? windowsAcl : required;
for (const [file, name] of missingPassingTests(requiredTests, results)) {
  process.stderr.write(`Missing passing host test: ${file} > ${name}\n`);
  process.exitCode = 1;
}
