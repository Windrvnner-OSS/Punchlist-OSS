// @vitest-environment node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

const browserCommand = 'npm run browser -- --jobs 2';
const smokeCommand = 'node tests/desktop/smoke.spec.mjs';
const paintCommand = 'node tests/desktop/hostPaint.spec.mjs';
const signinCommand = 'node tests/desktop/signin.spec.mjs';
type CommandResult = { status: number | string | undefined; stdout: string; stderr: string };

/** Stand in for npm's unrelated checks and builds; pass the real browser arguments and status through. */
function stubNpm(cwd: string) {
  fs.writeFileSync(path.join(cwd, 'npm'), `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.slice(0, 3).join(' ') === 'run browser --') {
  const env = { ...process.env };
  if (env.TEST_OMIT_SMOKE === '1') delete env.PUNCHLIST_GATE_SMOKE;
  const run = spawnSync(process.execPath, ['scripts/browser-all.mjs', ...args.slice(3)], { env, stdio: 'inherit' });
  process.exitCode = run.status ?? 1;
} else if (!['run check', 'exec -- vite build'].includes(args.join(' '))) {
  process.exitCode = 99;
}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(cwd, 'npm.cmd'), `@"${process.execPath}" "%~dp0npm" %*\r\n`);
}

/** Hold each worker's response until both have started. The worker deadline bounds a serial run. */
function fixtureServer(html: string) {
  const started = new Map<string, http.ServerResponse>();
  return http.createServer((request, response) => {
    if (request.url === '/start/browser' || request.url === '/start/smoke') {
      started.set(request.url, response);
      if (started.size === 2) {
        for (const worker of started.values()) worker.end();
      }
      return;
    }
    response.end(html);
  });
}

function waitForOtherWorker(worker: 'browser' | 'smoke') {
  return `await fetch('http://127.0.0.1:' + process.env.PUNCHLIST_PORT + '/start/${worker}', {
    signal: AbortSignal.timeout(5_000),
  });\n`;
}

/** Run the actual gate and browser entry points in a checkout-shaped fixture with no app build. */
async function runGate({
  browserFailed = false, smokeExit = 0, paintExit = 0, omitSmoke = false, verifyOverlap = false,
} = {}) {
  fs.mkdirSync('out', { recursive: true });
  const cwd = fs.mkdtempSync(path.resolve('out/check-all-test-'));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const write = (file: string, content: string) => fs.writeFileSync(path.join(cwd, file), content);
  for (const dir of ['scripts', 'src/backend', 'tests/browser', 'tests/desktop', 'dist/assets']) {
    fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  }
  for (const name of ['check-all', 'browser-all', 'browser-reason', 'browser-shard', 'gate-dir', 'gate-desktop']) {
    const file = `scripts/${name}.mjs`;
    fs.copyFileSync(file, path.join(cwd, file));
  }
  const temporaryFiles = 'src/backend/temporaryFile.mjs';
  fs.copyFileSync(temporaryFiles, path.join(cwd, temporaryFiles));
  write('scripts/office-check.mjs', 'export const usableOffice = () => ({ soffice: "fixture", version: "fixture" });');
  write('scripts/check-skipped-tests.mjs', '');
  write('scripts/desktop-build.mjs', '');
  write('scripts/socket-test-build.mjs', '');
  write('scripts/host-build.mjs', '');
  const browserOutput = browserFailed ? 'FAIL inventory\n0/1 passed' : 'PASS inventory\n1/1 passed';
  const browserStart = verifyOverlap ? waitForOtherWorker('browser') : '';
  const smokeStart = verifyOverlap ? waitForOtherWorker('smoke') : '';
  write('tests/browser/inventory.spec.mjs', `${browserStart}console.log(${JSON.stringify(browserOutput)});`);
  write('tests/desktop/smoke.spec.mjs', `${smokeStart}process.exit(${smokeExit});`);
  write('tests/desktop/signin.spec.mjs', '');
  write('tests/desktop/hostPaint.spec.mjs', `process.exit(${paintExit});`);
  write('tests/desktop/qaLogRecovery.spec.mjs', '');
  const html = '<title>Disposable browser gate</title>';
  write('dist/index.html', html);
  stubNpm(cwd);

  const server = fixtureServer(html);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The fixture server has no TCP port');
  const env = { ...process.env, PATH: `${cwd}${path.delimiter}${process.env.PATH}`, DISPLAY: 'fixture',
    PUNCHLIST_PORT: String(address.port), TEST_OMIT_SMOKE: omitSmoke ? '1' : '0' };
  const result = await new Promise<CommandResult>((resolve) => {
    execFile(process.execPath, ['scripts/check-all.mjs'], { cwd, env, timeout: 15_000 }, (error, stdout, stderr) => {
      resolve({ status: error ? error.code : 0, stdout, stderr });
    });
  });
  const gateRoot = path.join(cwd, 'out/gate');
  const [run] = fs.readdirSync(gateRoot);
  const read = (file: string) => {
    const report = path.join(gateRoot, run, file);
    if (!fs.existsSync(report)) throw new Error(`Missing ${file}\n${result.stdout}\n${result.stderr}`);
    return JSON.parse(fs.readFileSync(report, 'utf8'));
  };
  const { steps } = read('gate.json') as { steps: { cmd: string; status: number | null }[] };
  const outcomes = Object.fromEntries(steps.map(({ cmd, status }) => [cmd, status]));
  const stopped = result.stderr.split(/\r?\n/).find((line) => line.startsWith('check:all stopped: '));
  return { ...result, outcomes, stopped, browser: read('browser.json') };
}

it('reports an Electron smoke exit 7 after the browser checks pass', async () => {
  const { browser, outcomes, status, stopped } = await runGate({ smokeExit: 7 });
  expect(browser).toMatchObject({ jobs: 2, suites: [{ name: 'inventory', passed: 1, total: 1 }] });
  expect({ browser: outcomes[browserCommand], smoke: outcomes[smokeCommand], status, stopped }).toEqual({
    browser: 0, smoke: 7, status: 7, stopped: `check:all stopped: ${smokeCommand} failed`,
  });
  expect(outcomes).not.toHaveProperty(signinCommand);
}, 20_000);

it('continues to desktop sign-in after both browser and smoke pass', async () => {
  const { outcomes, status, stdout } = await runGate();
  expect([outcomes[browserCommand], outcomes[smokeCommand], outcomes[signinCommand], status]).toEqual([0, 0, 0, 0]);
  const hostBuild = Object.keys(outcomes).indexOf('node scripts/host-build.mjs');
  expect(hostBuild).toBeGreaterThanOrEqual(0);
  expect(hostBuild).toBeLessThan(Object.keys(outcomes).indexOf('npm run check'));
  expect(stdout).toContain('check:all passed');
}, 20_000);

it('starts the first browser suite and desktop smoke together in the two-slot queue', async () => {
  const { browser, status, stderr } = await runGate({ verifyOverlap: true });
  expect(status, stderr).toBe(0);
  expect(browser).toMatchObject({ jobs: 2, suites: [{ name: 'inventory', passed: 1, total: 1 }] });
}, 20_000);

it('stops at the browser failure when browser and smoke both fail', async () => {
  const { outcomes, status, stopped } = await runGate({ browserFailed: true, smokeExit: 7 });
  expect([outcomes[browserCommand], outcomes[smokeCommand], status]).toEqual([1, 7, 1]);
  expect(stopped).toBe(`check:all stopped: ${browserCommand} failed`);
  expect(outcomes).not.toHaveProperty(signinCommand);
}, 20_000);

it('fails the smoke stage when the passing browser run provides no smoke result', async () => {
  const { outcomes, status, stopped } = await runGate({ omitSmoke: true });
  expect({ browser: outcomes[browserCommand], smoke: outcomes[smokeCommand], status, stopped }).toEqual({
    browser: 0, smoke: 1, status: 1, stopped: `check:all stopped: ${smokeCommand} failed`,
  });
  expect(outcomes).not.toHaveProperty(signinCommand);
}, 20_000);

it('runs host paint after the desktop build and propagates its failure', async () => {
  const { outcomes, status, stopped } = await runGate({ paintExit: 7 });
  const steps = Object.keys(outcomes);
  expect(outcomes[paintCommand]).toBe(7);
  expect(steps.indexOf('node scripts/desktop-build.mjs')).toBeLessThan(steps.indexOf(paintCommand));
  expect(status).toBe(7);
  expect(stopped).toBe(`check:all stopped: ${paintCommand} failed`);
}, 20_000);
