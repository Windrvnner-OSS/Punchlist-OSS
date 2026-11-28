// Everything CI ran, on this PC, stopping at the first failed stage: the checks a commit must pass (types, lint,
// secrets, unit, backend and end-to-end tests), the build, the browser suites and the built desktop app end to end.
// CI on GitHub runs the same steps as parallel jobs, and its required checks gate merging; this local run is optional.
// The Windows installer is not built here.
// On Linux with no display, the desktop app runs on a virtual one (xvfb-run).
// It never makes paid model calls: every step runs without the Claude key or the live-run switch, even when the shell
// holds them (npm run e2e:live is the one way to run the live tests).
// Each run writes its stage times and test results to out/gate/<time>/ (gate.json, vitest.json, browser.json,
// smoke.json); `node scripts/gate-compare.mjs <before> <after>` compares two runs.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopCommand } from './gate-desktop.mjs';
import { usableOffice } from './office-check.mjs';

// by any spelling: Windows treats environment names without regard to case
const excluded = ['PUNCHLIST_AI_KEY', 'PUNCHLIST_LIVE', 'PUNCHLIST_AI_CHECK', 'PUNCHLIST_GATE_SMOKE'];
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !excluded.includes(key.toUpperCase())));
const started = Date.now();
requireOffice();
const gateDir = path.resolve('out/gate', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(gateDir, { recursive: true });
env.PUNCHLIST_GATE_DIR = gateDir;
const desktopSuites = process.platform === 'linux' ? ['signin', 'qaLogRecovery'] : ['signin'];
const steps = [
  ['npm', ['run', 'check']],
  // reads the report the Vitest step above just wrote to PUNCHLIST_GATE_DIR
  ['node', ['scripts/check-skipped-tests.mjs', '--scope', 'platform']],
  ['npm', ['exec', '--', 'vite', 'build']],
  ['node', ['scripts/desktop-build.mjs']],
  ['npm', ['run', 'browser', '--', '--jobs', '2'], { PUNCHLIST_GATE_SMOKE: '1' }],
  ...desktopSuites.map(desktopCommand),
];
const commit = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const gate = { commit, cpus: os.cpus().length, started: new Date(started).toISOString(), steps: [] };
for (const [cmd, args, extraEnv] of steps) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const stepStarted = Date.now();
  const stepEnv = { ...env, ...extraEnv };
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: stepEnv, shell: process.platform === 'win32' });
  const secs = Math.round((Date.now() - stepStarted) / 100) / 10;
  const step = { cmd: `${cmd} ${args.join(' ')}`, secs, status: r.status };
  gate.steps.push(step);
  if (extraEnv?.PUNCHLIST_GATE_SMOKE && !recordSmokeStep() && step.status === 0) {
    console.error('No passing desktop smoke result was recorded.');
    step.status = 1;
  }
  if (step.status !== 0) {
    finishGate();
    console.error(`\ncheck:all stopped: ${cmd} ${args.join(' ')} failed`);
    process.exit(step.status ?? 1);
  }
}
finishGate();
console.log('\ncheck:all passed');

/** Record the smoke duration separately for comparisons, even though it used a browser slot. */
function recordSmokeStep() {
  const report = path.join(gateDir, 'browser.json');
  try {
    const { smoke } = JSON.parse(fs.readFileSync(report, 'utf8'));
    if (!smoke) return false;
    gate.steps.push({ ...smoke, overlaps: true });
    return smoke.status === 0;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Could not read the browser stage report: ${error.message}`);
    return false;
  }
}

/** Writes gate.json, also after a failed step, and prints one line per step with its time. */
function finishGate() {
  gate.wallSecs = Math.round((Date.now() - started) / 100) / 10;
  fs.writeFileSync(path.join(gateDir, 'gate.json'), JSON.stringify(gate, null, 2));
  console.log(`\nStage times (results in ${path.relative(process.cwd(), gateDir)}):`);
  for (const step of gate.steps) {
    const overlap = step.overlaps ? ' (browser slot)' : '';
    console.log(`${String(step.secs).padStart(8)}s  ${step.status === 0 ? 'ok  ' : 'FAIL'}  ${step.cmd}${overlap}`);
  }
  console.log(`Wall time: ${gate.wallSecs}s`);
}

/** LibreOffice must convert spreadsheets before the run; the tests that need it then run on it, never skip (#85). */
function requireOffice() {
  try {
    const { soffice, version } = usableOffice();
    console.log(`LibreOffice ${soffice}: ${version}`);
    env.PUNCHLIST_OFFICE = 'required';
  } catch (error) {
    console.error(`check:all stopped: ${error.message}`);
    process.exit(1);
  }
}
