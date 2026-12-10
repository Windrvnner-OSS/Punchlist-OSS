// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { done } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';
import { hasHostOffice } from './hostWorkData';

let program: Awaited<ReturnType<typeof buildProofProgram>>;
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  root = mkdtempSync(path.resolve('out/cli-proof-stop-'));
}, processTimeout);
afterAll(async () => {
  if (root) await stopHostsUnder(root);
  if (root) rmSync(root, { recursive: true, force: true });
  if (program) rmSync(program.dir, { recursive: true, force: true });
}, processTimeout);

test('stopping without a running host is a successful no-op', async () => {
  const pc = profile(program.file, path.join(root, 'absent'));
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'notRunning' });
  expect(done(await pc.json('stop', 'host', '--restart'))).toEqual({ host: 'notRunning' });
}, processTimeout);

test('stop validates arguments before contacting the host', async () => {
  const pc = profile(program.file, path.join(root, 'invalid'));
  expect((await pc.json('stop', 'host', '--base', '1')).code).toBe(2);
  expect((await pc.json('stop', 'host', 'unexpected')).code).toBe(2);
}, processTimeout);

test.skipIf(!hasHostOffice)('stopping a setup host releases it before the next CLI connection', async () => {
  const pc = profile(program.file, path.join(root, 'setup'));
  done(await pc.json('login', '--status'));
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'notRunning' });
  done(await pc.json('login', '--status'));
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);

test.skipIf(!hasHostOffice)('restart loads the replacement host file and serves requests', async () => {
  const pc = profile(program.file, path.join(root, 'restart'));
  done(await pc.json('login', '--status'));
  const entry = path.join(program.dir, 'host.mjs');
  const original = readFileSync(entry, 'utf8');
  const marker = path.join(root, 'replacement-started');
  const record = `import { writeFileSync as mark } from 'node:fs'; mark(${JSON.stringify(marker)}, 'started');\n`;
  try {
    writeFileSync(entry, record + original);
    expect(done(await pc.json('stop', 'host', '--restart'))).toEqual({ host: 'restarted' });
    expect(readFileSync(marker, 'utf8')).toBe('started');
    done(await pc.json('login', '--status'));
  } finally {
    writeFileSync(entry, original);
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
