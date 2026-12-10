/**
 * One run of LibreOffice, started so that it ends with this process (see ownedCommand.ts), and stopped whole, with
 * everything it started, when it overruns.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownedCommand } from './ownedCommand';
import { makeStagingFolder } from './temporaryFile.mjs';
import { noted } from '../ports/errorNotes';

/** The program could not be confirmed ended, so the settings folder it may still be using must not be handed on. */
export class StillRunning extends Error {}

type TaskkillResult = { code: number | null; stderr: string };
export type InvokeTaskkill = (file: string, args: string[]) => Promise<TaskkillResult>;

const invokeTaskkill: InvokeTaskkill = (file, args) => new Promise((resolve, reject) => {
  let stderr = '';
  const child = spawn(file, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.once('error', reject);
  child.once('close', (code) => resolve({ code, stderr }));
});

/** `taskkill` ends a program and everything it started; code 128 says it was already gone. */
function taskkillTree(pid: number, invoke: InvokeTaskkill): Promise<Error | null> {
  const { SystemRoot: systemRoot } = process.env;
  if (!systemRoot) return Promise.resolve(new Error('the Windows system folder (SystemRoot) is not set'));
  const taskkill = path.win32.join(systemRoot, 'System32', 'taskkill.exe');
  return invoke(taskkill, ['/pid', String(pid), '/T', '/F']).then(({ code, stderr }) =>
    code === 0 || code === 128 ? null : new Error(`taskkill exit ${code}${stderr ? `: ${stderr.trim()}` : ''}`),
  (error: Error) => error);
}

/** Stops a program and everything it started; resolves to why it could not, null when it has been stopped. */
export function killTree(pid: number, invoke: InvokeTaskkill = invokeTaskkill): Promise<Error | null> {
  if (process.platform === 'win32') return taskkillTree(pid, invoke);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return Promise.resolve(error as Error);
  }
  return Promise.resolve(null);
}

/**
 * Runs a program and waits. When it overruns, it and everything it started are stopped, and the run fails only once
 * the stop is confirmed, so a next run never meets them; if it cannot be confirmed the failure is a `StillRunning`.
 */
export function run(cmd: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((done, failed) => {
    // what the program says on its error stream goes to a file, so a child it leaves running cannot hold this open,
    // and is shown if it fails (Decision: No error is thrown away)
    const errors = path.join(makeStagingFolder(os.tmpdir()), 'stderr.txt');
    const errorFd = fs.openSync(errors, 'w');
    // read once, whichever ending comes first, and the file is removed with it
    let spoken: string | null = null;
    const said = () => spoken ??= (() => {
      try {
        return fs.readFileSync(errors, 'utf8').trim();
      } catch (error) {
        noted(error, 'reading the LibreOffice error file');
        return '';
      } finally {
        fs.rmSync(path.dirname(errors), { recursive: true, force: true });   // `force` ignores a folder already gone
      }
    })();
    const owned = ownedCommand(cmd, args);
    const child = spawn(owned.file, owned.args, {
      stdio: ['ignore', 'ignore', errorFd], windowsHide: true, detached: owned.detached,
    });
    fs.closeSync(errorFd);
    let killed: Promise<Error | null> | null = null;
    const unstoppable = (problem: Error) => {
      const text = said();
      const reason = `it took too long and could not be stopped${text ? `: ${text}` : ''}`;
      failed(new StillRunning(reason, { cause: problem }));
    };
    const stop = setTimeout(() => {
      killed = killTree(child.pid as number);
      void killed.then((problem) => problem && unstoppable(problem));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(stop);
      said();
      failed(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(stop);
      const text = said();
      if (killed) {
        // the stop must be confirmed as well as the launcher gone: `taskkill` may still be ending the rest
        const tooLong = new Error(text ? `it took too long: ${text}` : 'it took too long');
        return void killed.then((problem) => problem ? unstoppable(problem) : failed(tooLong));
      }
      if (code === 0) return done();
      const how = signal ? `stopped by ${signal}` : `exit ${code}`;
      failed(new Error(text ? `${how}: ${text}` : how));
    });
  });
}
