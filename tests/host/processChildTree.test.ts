import { processTimeout } from '../deadlines';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withDetachedProofHostCleanup } from '../cli/proof/detachedHostCleanup';
import { stopHostsUnder } from '../cli/proof/program';
import { expect, test, vi } from 'vitest';
import { processRunning } from '../../src/backend/processIdentity';
import { LATE, settledWithin } from '../../src/host/boundedWait';
import { proofHostStart, runChild, startChild, stopLifecycleHost } from '../processChild';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout'));

const worker = `
  require('node:fs').writeSync(1, 'ready:' + process.pid + '\\n');
  setInterval(() => {}, 1000);
`;
const launcher = `
  const { spawn } = require('node:child_process');
  spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'inherit' });
  setInterval(() => {}, 1000);
`;

test('hard stop ends an owned launcher and its descendant', async () => {
  let markReady!: (pid: number) => void;
  const ready = new Promise<number>((resolve) => { markReady = resolve; });
  let output = '';
  const child = startChild({
    name: 'tree-stop launcher', file: process.execPath, args: ['-e', launcher],
    onOutput(_stream, text) {
      output += text;
      const match = /ready:(\d+)\n/.exec(output);
      if (match) markReady(Number(match[1]));
    },
  });
  const pid = await settledWithin(ready, 5_000);
  try {
    expect(pid).not.toBe(LATE);
    expect(processRunning(child.pid!)).toBe(true);
    expect(processRunning(pid as number)).toBe(true);
    await child.stop('hard');
    expect(processRunning(child.pid!)).toBe(false);
    await vi.waitFor(() => expect(processRunning(pid as number)).toBe(false));
  } finally {
    await child.stop('hard');
  }
});

function launchDetachedHost(folder: string, pidFile: string, stopWitness: string) {
  const detached = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => {
      const present = fs.existsSync(${JSON.stringify(folder)});
      fs.writeFileSync(${JSON.stringify(stopWitness)}, present ? 'present' : 'missing');
      process.exit(0);
    });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const launch = `
    require('node:child_process').spawn(
      process.execPath, ['-e', ${JSON.stringify(detached)}], { detached: true, stdio: 'ignore' },
    ).unref();
  `;
  return runChild({ name: 'proof host launcher', file: process.execPath, args: ['-e', launch] });
}

test('failed fixture work still stops its detached host before removal', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'detached-proof-host-'));
  const pidFile = path.join(folder, 'pid');
  const stopWitness = `${folder}-stop-order`;
  const handoff = path.join(folder, 'host.json');
  const failure = new Error('proof fixture work failed after handoff');
  let identity: { pid: number; start: string } | undefined;
  try {
    const work = withDetachedProofHostCleanup(folder, handoff, async () => {
      expect((await launchDetachedHost(folder, pidFile, stopWitness)).code).toBe(0);
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
      const pid = Number(readFileSync(pidFile, 'utf8'));
      const start = await proofHostStart(pid, 'the detached proof host');
      expect(start).not.toBeNull();
      identity = { pid, start: start! };
      writeFileSync(handoff, JSON.stringify(identity));
      expect(processRunning(pid)).toBe(true);
      throw failure;
    });
    await expect(work).rejects.toBe(failure);
    expect(processRunning(identity!.pid)).toBe(false);
    if (process.platform !== 'win32') expect(readFileSync(stopWitness, 'utf8')).toBe('present');
    expect(existsSync(folder)).toBe(false);
  } finally {
    if (identity) await stopLifecycleHost(identity, 'the detached proof host');
    rmSync(folder, { recursive: true, force: true });
    rmSync(stopWitness, { force: true });
  }
}, processTimeout);

test('proof host cleanup stops only the host whose profile is under the named folder', async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'proof-host-profile-'));
  const script = path.join(base, 'host.mjs');
  writeFileSync(script, "setInterval(() => {}, 1000);");
  const folder = path.join(base, 'target');
  const target = startChild({ name: 'target proof host', file: process.execPath, args: [script, folder] });
  const other = startChild({
    name: 'neighboring proof host', file: process.execPath, args: [script, folder + '-other'],
  });
  try {
    await stopHostsUnder(folder);
    expect(processRunning(target.pid!), 'the matching profile survived cleanup').toBe(false);
    expect(processRunning(other.pid!), 'the neighboring profile was also stopped').toBe(true);
  } finally {
    await Promise.all([target.stop('hard'), other.stop('hard')]);
    rmSync(base, { recursive: true, force: true });
  }
}, processTimeout);
