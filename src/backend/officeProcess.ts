/**
 * One run of LibreOffice, started so that it ends with this process (see ownedCommand.ts), and stopped whole, with
 * everything it started, when it overruns.
 */
import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Socket } from 'node:net';
import { chained, expected } from '../domain/errors';
import { ownedCommand } from './ownedCommand';
import { makeStagingFolder } from './temporaryFile.mjs';
import { noted } from '../ports/errorNotes';

/** The program could not be confirmed ended, so the settings folder it may still be using must not be handed on. */
export class StillRunning extends Error {}

type TaskkillResult = {
  code: number | null;
  stderr: string;
  signal?: NodeJS.Signals | null;
  command?: string;
};
export type InvokeTaskkill = (file: string, args: string[]) => Promise<TaskkillResult>;

const invokeTaskkill: InvokeTaskkill = (file, args) => new Promise((resolve, reject) => {
  let stderr = '';
  const child = spawn(file, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const command = [file, ...args].join(' ');
  child.unref();
  if (child.stderr instanceof Socket) child.stderr.unref();
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.stderr.on('error', (error) => noted(error, `reading stderr from ${command}`));
  let settled = false;
  child.on('error', (error) => {
    const problem = chained(command, error);
    if (settled) {
      noted(problem, 'late Windows tree-stop helper error');
      return;
    }
    settled = true;
    reject(problem);
  });
  child.once('close', (code, signal) => {
    settled = true;
    resolve({ code, stderr, signal, command });
  });
});

/** Only a successful helper confirms the tree stop (#2130). */
async function taskkillTree(pid: number, invoke: InvokeTaskkill): Promise<Error | null> {
  const { SystemRoot: systemRoot } = process.env;
  if (!systemRoot) return new Error('the Windows system folder (SystemRoot) is not set');
  const file = path.win32.join(systemRoot, 'System32', 'taskkill.exe');
  const args = ['/pid', String(pid), '/T', '/F'];
  const command = [file, ...args].join(' ');
  try {
    const result = await invoke(file, args);
    return taskkillFailure(result);
  } catch (error) {
    return chained(`could not complete ${command}`, error);
  }
}

function taskkillFailure({ code, stderr, signal, command = 'taskkill' }: TaskkillResult): Error | null {
  if (code === 0) return null;
  const status = signal ? `stopped by ${signal}` : `exit ${code}`;
  return new Error(`${command} ${status}${stderr ? `: ${stderr}` : ''}`);
}

function killGroup(pid: number): Error | null {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return error as Error;
    expected(error, 'ESRCH');
  }
  return null;
}

/** Test owners inject a helper invocation that shares their shutdown deadline. */
export async function killTree(pid: number, invoke: InvokeTaskkill): Promise<Error | null> {
  return process.platform === 'win32' ? taskkillTree(pid, invoke) : killGroup(pid);
}

type StopState = { exited: boolean; problem: Error | null };

export type OfficeTransport = {
  spawn(file: string, args: string[], options: SpawnOptions): ChildProcess;
  stopGroup(child: ChildProcess, pid: number): Error | null;
  stopHandle(child: ChildProcess): boolean;
};

const officeTransport: OfficeTransport = {
  spawn: (file, args, options) => spawn(file, args, options),
  stopGroup: (_child, pid) => killGroup(pid),
  stopHandle: (child) => child.kill('SIGKILL'),
};

/** Decision #2130: direct delivery is best effort and cannot confirm the tree stopped. */
function stopLauncher(child: ChildProcess, transport: OfficeTransport, unconfirmed: (error: Error) => void) {
  let delivered: boolean;
  try {
    delivered = transport.stopHandle(child);
  } catch (error) {
    const problem = chained('directly stopping the LibreOffice launcher', error);
    noted(problem, 'stopping LibreOffice');
    unconfirmed(problem);
    return;
  }
  if (!delivered) unconfirmed(new Error('direct LibreOffice launcher SIGKILL returned false'));
}

function stopOffice(
  child: ChildProcess, state: StopState, transport: OfficeTransport, unconfirmed: (error: Error) => void,
) {
  if (child.pid === undefined) return;
  if (process.platform !== 'win32') {
    state.problem = transport.stopGroup(child, child.pid);
    if (state.problem) unconfirmed(state.problem);
    return;
  }
  // A failed tree stop can still end the launcher. Only target the original live handle.
  state.problem = new Error('the Windows process tree stop was not confirmed');
  void taskkillTree(child.pid, invokeTaskkill).then((problem) => {
    state.problem = problem;
    if (!problem) return;
    noted(problem, 'stopping the LibreOffice process tree');
    if (!state.exited) stopLauncher(child, transport, unconfirmed);
  });
}

function officeExitError(code: number | null, signal: NodeJS.Signals | null, text: string, timedOut: boolean) {
  const how = timedOut ? 'it took too long' : signal ? `stopped by ${signal}` : `exit ${code}`;
  return new Error(text ? `${how}: ${text}` : how);
}

/**
 * Runs a program and waits. When it overruns, it and everything it started are stopped, and the run fails only once
 * the stop is confirmed, so a next run never meets them; if it cannot be confirmed the failure is a `StillRunning`.
 */
export function run(
  cmd: string, args: string[], timeoutMs: number, transport: OfficeTransport = officeTransport,
): Promise<void> {
  return new Promise((done, failed) => {
    // Send stderr to a file so a child cannot keep it open and the error is still available on failure.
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
    const child = transport.spawn(owned.file, owned.args, {
      stdio: ['ignore', 'ignore', errorFd], windowsHide: true, detached: owned.detached,
    });
    fs.closeSync(errorFd);
    let stopping: StopState | undefined;
    const unstoppable = (problem: Error) => {
      const text = said();
      const reason = `it took too long and could not be stopped${text ? `: ${text}` : ''}`;
      failed(new StillRunning(reason, { cause: problem }));
    };
    const stop = setTimeout(() => {
      stopping = { exited: false, problem: null };
      stopOffice(child, stopping, transport, unstoppable);
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(stop);
      if (stopping) {
        // Node emits kill errors synchronously, before kill() returns its status.
        const problem = chained('LibreOffice launcher error during stop', error);
        noted(problem, 'stopping LibreOffice');
        if (!stopping.exited) unstoppable(problem);
        return;
      }
      said();
      failed(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(stop);
      const text = said();
      if (stopping) {
        stopping.exited = true;
        // Launcher exit is necessary, but cannot prove that the helper stopped the tree.
        if (stopping.problem) return unstoppable(stopping.problem);
      } else if (code === 0) {
        return done();
      }
      failed(officeExitError(code, signal, text, stopping !== undefined));
    });
  });
}
