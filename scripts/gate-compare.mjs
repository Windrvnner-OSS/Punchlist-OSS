// Compares two check:all runs (out/gate/<time>/ folders) to prove a speed-up kept every test:
//   node scripts/gate-compare.mjs <before-dir> <after-dir>
// Reports changed stage times and fails when a previously passing stage or test is lost.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideGate } from './gate-dir.mjs';

/** One run's files; a file a run did not write (its stage never ran), or a folder outside out/gate/, reads as null. */
export function readGate(dir) {
  const root = insideGate(dir);
  const read = (name) => {
    if (!root) return null;
    const file = path.join(root, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  const gate = read('gate.json');
  return { gate, vitest: read('vitest.json') };
}

/**
 * A Vitest file name as the repo-relative path, with / separators. The report holds absolute paths and not the
 * checkout root, and every test file sits in the top-level tests/ folder with no tests/ folder below it, so the path
 * starts at the last tests/ folder (#1382): a checkout path that itself holds tests/ gives the same key.
 */
export function repoRelativeTestPath(name) {
  return name.replace(/\\/g, '/').replace(/^(?:.*\/)?(?=tests\/)/, '');
}

/** Each Vitest assertion with its file as the repo-relative path, so two checkouts compare equal. */
export function vitestResults(vitest) {
  return (vitest?.testResults ?? []).flatMap((file) => {
    const name = repoRelativeTestPath(file.name);
    return (file.assertionResults ?? []).map((test) => ({ file: name, fullName: test.fullName, status: test.status }));
  });
}

/** Vitest results by "file > full name". */
function vitestStatuses(vitest) {
  return new Map(vitestResults(vitest).map(({ file, fullName, status }) => [`${file} > ${fullName}`, status]));
}

/** Problems with tests that passed before and no longer pass. */
function lostCoverage(before, after) {
  const problems = [];
  const vitestAfter = vitestStatuses(after.vitest);
  for (const [id, status] of vitestStatuses(before.vitest)) {
    if (status !== 'passed') continue;
    const now = vitestAfter.get(id);
    if (now !== 'passed') problems.push(`Vitest test ${now ? now : 'missing'}: ${id}`);
  }
  return problems;
}

/** Each stage's seconds before and after, and the stages that passed before and failed or never ran after. */
function stageTimes(before, after) {
  const lines = [];
  const problems = [];
  const stepsAfter = new Map((after.gate?.steps ?? []).map((step) => [step.cmd, step]));
  for (const step of before.gate?.steps ?? []) {
    const now = stepsAfter.get(step.cmd);
    const delta = now ? (now.secs - step.secs).toFixed(1) : 'n/a';
    const columns = [`${step.secs}s`, `${now?.secs ?? '-'}s`, delta].map((cell) => cell.padStart(9));
    lines.push(`${columns.join('')}  ${step.cmd}`);
    if (step.status === 0 && now?.status !== 0) problems.push(`Stage ${now ? 'failed' : 'did not run'}: ${step.cmd}`);
  }
  return { lines, problems };
}

function timeouts(run) {
  return (run.vitest?.testResults ?? []).flatMap((file) => file.assertionResults ?? [])
    .filter((test) => (test.failureMessages ?? []).some((message) => /timed out/i.test(message))).length;
}

/** The report lines and the problems found between two runs. */
export function compareGates(before, after) {
  const stages = stageTimes(before, after);
  const lines = ['   before    after     diff  stage', ...stages.lines,
    `Vitest timeouts: ${timeouts(before)} before, ${timeouts(after)} after.`];
  return { lines, problems: [...stages.problems, ...lostCoverage(before, after)] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [beforeDir, afterDir] = process.argv.slice(2);
  if (!beforeDir || !afterDir) {
    console.error('Usage: node scripts/gate-compare.mjs <before-dir> <after-dir>');
    process.exit(2);
  }
  const runs = [beforeDir, afterDir].map(readGate);
  const empty = [beforeDir, afterDir].filter((dir, i) => !runs[i].gate);
  if (empty.length) {
    console.error(`No run recorded (no gate.json under out/gate/) in: ${empty.join(', ')}`);
    process.exit(2);
  }
  const { lines, problems } = compareGates(runs[0], runs[1]);
  console.log(lines.join('\n'));
  for (const problem of problems) console.error(`LOST ${problem}`);
  console.log(problems.length ? `\n${problems.length} problems: coverage or stages were lost` : '\nSame coverage');
  process.exit(problems.length ? 1 : 0);
}
