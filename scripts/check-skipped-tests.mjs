// Fails CI on a test that skipped and is not listed in scripts/skipped-tests-allowance.json, and on a test file that
// Vitest never runs.
//   node scripts/check-skipped-tests.mjs [<vitest.json>] [--scope never|platform]
//   node scripts/check-skipped-tests.mjs --files
// The report is the one a run writes to PUNCHLIST_GATE_DIR (default: that folder's vitest.json). A skipped test is
// listed with its file, name, platform and reason. Use the default scope for a shard. Use --scope platform to
// check for stale entries for the current platform in the files covered by the report.
// An entry with `root: true` counts only when run as root.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { allowanceProblems, decisionEntries, entryProblems, groupMatches } from './allowance.mjs';
import { vitestResults } from './gate-compare.mjs';
import { insideGate } from './gate-dir.mjs';
import { liveExclude, releaseTests } from './vitest-files.mjs';

const allowancePath = 'scripts/skipped-tests-allowance.json';
const notRun = new Set(['skipped', 'pending', 'todo']);

// Each test the report shows as skipped, pending or todo, with the platform of the run.
export function skippedMatches(report, platform) {
  return vitestResults(report)
    .filter(({ status }) => notRun.has(status))
    .map(({ file, fullName }) => ({ file, kind: 'skipped', line: fullName, platform }));
}

// An entry with `root: true` stands for a skip that happens only when the run is root (#1242). It excuses a skip, and
// can go stale, only in a run as root; in any other run only its shape is checked.
export function skippedProblems(matches, allowance, { decisions, verified, scope, root }) {
  const active = allowance.filter((entry) => root || entry.root !== true);
  const rootOnly = allowance.filter((entry) => !active.includes(entry));
  return [
    ...entryProblems(rootOnly, decisions, verified),
    ...allowanceProblems(groupMatches(matches), active, { decisions, verified, scope }),
  ];
}

// The test files, among `files`, that Vitest does not list in `runFiles`. A plain run leaves out the live tests and
// the AI check, and the release measurements that need staged artifacts (scripts/vitest-files.mjs), so they are not
// reported; any other exclusion is.
export function unrunTestFiles(files, runFiles) {
  const leftOutOnPurpose = (file) => [...liveExclude({}), ...releaseTests]
    .some((pattern) => path.matchesGlob(file, pattern));
  return files
    .filter((file) => !runFiles.includes(file) && !leftOutOnPurpose(file))
    .map((file) => `${file} is never run by Vitest`);
}

// The files Vitest itself would run, from its configuration's include and exclude, as paths from the repository root.
// The live switches and the job's exclusions are cleared so the list is the one a plain run uses.
export function vitestRunFiles(args = [], run = execFileSync) {
  const vitest = path.resolve('node_modules/vitest/vitest.mjs');
  const env = { ...process.env, PUNCHLIST_LIVE: '', PUNCHLIST_AI_CHECK: '', PUNCHLIST_EXCLUDE_TESTS: '' };
  const listed = run(process.execPath, [vitest, 'list', '--filesOnly', '--json', ...args], { env });
  const fromRoot = (file) => path.relative(process.cwd(), file).split(path.sep).join('/');
  return JSON.parse(listed.toString('utf8')).map(({ file }) => fromRoot(file));
}

function platformScope(report) {
  const files = new Set(vitestResults(report).map(({ file }) => file));
  return (entry) => entry.platform === process.platform && files.has(entry.file);
}

function readReport(reportPath) {
  let cause;
  try {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (Array.isArray(report.testResults) && report.testResults.length > 0) return report;
  } catch (error) {
    cause = error; // an unreadable report is reported below, as a missing one is
  }
  throw new Error(`No Vitest report at ${reportPath}`, { cause });
}

// Every shape of test file Vitest could run (its default include is *.{test,spec}, ours only .test). The .spec.mjs
// files are not among them: CI runs those with node (.github/workflows/ci.yml).
export const isTestFile = (file) => /^tests\/.*(?:\.test\.[mc]?[jt]sx?|\.spec\.tsx?)$/.test(file);

function trackedTestFiles() {
  const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z', 'tests'];
  const tracked = execFileSync('git', args, { encoding: 'utf8' }).split('\0');
  return [...new Set(tracked)].filter((file) => isTestFile(file) && existsSync(file));
}

function reportProblems(args) {
  const flag = args.indexOf('--scope');
  const scopeName = flag === -1 ? 'never' : args[flag + 1];
  if (scopeName !== 'never' && scopeName !== 'platform') throw new Error('--scope is never or platform');
  const named = args.find((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--scope');
  const gateReport = insideGate(process.env.PUNCHLIST_GATE_DIR);
  const reportPath = named ?? (gateReport && path.join(gateReport, 'vitest.json'));
  const report = readReport(reportPath ?? 'PUNCHLIST_GATE_DIR/vitest.json');
  const allowance = JSON.parse(readFileSync(allowancePath, 'utf8'));
  const decisions = decisionEntries(readFileSync('docs/decisions.md', 'utf8'));
  const verified = JSON.parse(readFileSync('scripts/verified-decisions.json', 'utf8'));
  const matches = skippedMatches(report, process.platform);
  // The check runs in the same job as Vitest, so this process is root exactly when the tests ran as root.
  const root = process.getuid?.() === 0;
  const scope = scopeName === 'platform' ? platformScope(report) : () => false;
  return skippedProblems(matches, allowance, { decisions, verified, scope, root });
}

function main() {
  const args = process.argv.slice(2);
  try {
    const unrun = () => unrunTestFiles(trackedTestFiles(), vitestRunFiles());
    const problems = args.includes('--files') ? unrun() : reportProblems(args);
    for (const problem of problems) console.error(problem);
    if (problems.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
