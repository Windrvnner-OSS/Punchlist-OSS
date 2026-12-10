import { noted } from '../../src/ports/errorNotes';
// What the stop proofs share (#2009): a hold file per kind of model ask (tests/cli/proof/standInHold.ts), and the
// program run as a process that a test can kill the way a person closes the terminal.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { proofWait, typedNameOf, until } from '../cli/proof/program';
import { HOLD_KINDS } from '../cli/proof/standInHold';
import { done, type Pc } from '../cli/proof/team';

type Kind = (typeof HOLD_KINDS)[number];

/** The hold files under a test's folder: the profile's environment that names them, and how a test works them. */
export function holdsUnder(root: string) {
  const fileOf = (kind: Kind) => path.join(root, `hold-${kind.toLowerCase()}`);
  const env = Object.fromEntries(HOLD_KINDS.map((kind) => [`PUNCHLIST_PROOF_HOLD_${kind}`, fileOf(kind)]));
  /** How many lines of the hold say `word` (asked, passed or ended). */
  const count = (kind: Kind, word: string) => existsSync(fileOf(kind))
    ? readFileSync(fileOf(kind), 'utf8').split('\n').filter((line) => line === word).length
    : 0;
  return {
    env,
    count,
    /** Hold every ask of a kind, after letting the first `pass` of them answer. */
    hold: (kind: Kind, pass = 0) => writeFileSync(fileOf(kind), pass ? `pass ${pass}\n` : ''),
    /** Take the hold away: the asks it held answer, and new ones answer at once. */
    release: (kind: Kind) => rmSync(fileOf(kind), { force: true }),
    /** Wait until `asks` asks of a kind are held. */
    held: (kind: Kind, asks = 1) => until(`${asks} ${kind} ask(s) to be held`, async () => count(kind, 'asked'),
      (asked) => asked >= asks),
    /** Wait until `asks` held asks of a kind ended with their call's stop. */
    ended: (kind: Kind, asks = 1) => until(`${asks} held ${kind} ask(s) to end`, async () => count(kind, 'ended'),
      (ended) => ended >= asks),
  };
}

export type Holds = ReturnType<typeof holdsUnder>;

/** A command started as its own process; `exited` settles with its exit code and output. */
export function startCli(pc: Pc, file: string, env: Record<string, string>, ...argv: string[]) {
  const child: ChildProcess = spawn('node', [file, ...argv, '--format', 'json'],
    { env: { ...process.env, PUNCHLIST_HOME: pc.home, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout?.on('data', (chunk) => { out += chunk; });
  child.stderr?.on('data', (chunk) => { out += chunk; });
  const exit = once(child, 'exit').then(([code, signal]) => ({ code, signal, out }));
  // The caller may be waiting for a model hold before it starts waiting for the process to exit.
  void exit.catch((error) => noted(error, 'running a proof CLI command'));
  const what = `the CLI command ${typedNameOf(argv) ?? argv[0]} to exit`;
  return {
    child,
    get exited() {
      let timer: ReturnType<typeof setTimeout>;
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          child.kill();
          reject(new Error(`Timed out waiting for ${what}`));
        }, proofWait(what).timeout);
      });
      return Promise.race([exit, late]).finally(() => clearTimeout(timer));
    },
  };
}

/** Close the command the way a person's closed terminal does: the process is gone at once. */
export async function killCli(started: ReturnType<typeof startCli>) {
  started.child.kill('SIGKILL');
  await started.exited;
}

/** The failure log holds nothing: no stop was kept as a model service's failure. */
export async function noFailures(pc: Pc) {
  expect(done(await pc.json('failures'))).toEqual([]);
}
