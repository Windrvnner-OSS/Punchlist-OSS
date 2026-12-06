// Local gate: check the host transport, application tests, and the built program without live model calls.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { usableOffice } from './office-check.mjs';

const excluded = ['PUNCHLIST_AI_KEY', 'PUNCHLIST_LIVE', 'PUNCHLIST_AI_CHECK'];
const safeEnvironment = (env) => Object.fromEntries(
  Object.entries(env).filter(([key]) => !excluded.includes(key.toUpperCase())),
);

function gateSteps() {
  return [
    ['node', ['scripts/socket-test-build.mjs']],
    ['node', ['scripts/host-build.mjs']],
    ['npm', ['run', 'check']],
    ['node', ['scripts/check-skipped-tests.mjs', '--scope', 'platform']],
    ['node', ['scripts/check-host-confirmation-tests.mjs']],
    ['npm', ['run', 'cli:build']],
  ];
}

/** Run the steps in order and keep their outcomes even when a step fails. */
export function runGate({ run = spawnSync, office = usableOffice, base = path.resolve('out/gate') } = {}) {
  const started = Date.now();
  try {
    const { soffice, version } = office();
    console.log(`LibreOffice ${soffice}: ${version}`);
  } catch (error) {
    console.error(`check:all stopped: ${error.message}`);
    return 1;
  }
  const dir = path.join(base, new Date(started).toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...safeEnvironment(process.env), PUNCHLIST_GATE_DIR: dir, PUNCHLIST_OFFICE: 'required' };
  const commit = run('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim();
  const gate = { commit, cpus: os.cpus().length, started: new Date(started).toISOString(), steps: [], wallSecs: 0 };
  const status = runSteps(gateSteps(), run, env, gate.steps);
  gate.wallSecs = elapsed(started);
  fs.writeFileSync(path.join(dir, 'gate.json'), JSON.stringify(gate, null, 2));
  report(gate, dir, status);
  return status;
}

const elapsed = (started) => Math.round((Date.now() - started) / 100) / 10;

function runSteps(steps, run, env, outcomes) {
  for (const [cmd, args] of steps) {
    const command = `${cmd} ${args.join(' ')}`;
    console.log(`\n> ${command}`);
    const started = Date.now();
    const result = run(cmd, args, { stdio: 'inherit', env, shell: process.platform === 'win32' && cmd === 'npm' });
    const status = result.status ?? 1;
    outcomes.push({ cmd: command, secs: elapsed(started), status });
    if (status !== 0) return status;
  }
  return 0;
}

function report(gate, dir, status) {
  console.log(`\nStage times (results in ${path.relative(process.cwd(), dir)}):`);
  for (const step of gate.steps) {
    const state = step.status === 0 ? 'ok  ' : 'FAIL';
    console.log(`${String(step.secs).padStart(8)}s  ${state}  ${step.cmd}`);
  }
  console.log(`Wall time: ${gate.wallSecs}s`);
  if (status === 0) console.log('\ncheck:all passed');
  else console.error(`\ncheck:all stopped: ${gate.steps.at(-1).cmd} failed`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runGate();
}
