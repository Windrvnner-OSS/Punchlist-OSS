// The built `punchlist` program, run as separate processes in a fresh profile (#1739).
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { TestRunner } from 'vitest';
import { processTimeout, wholeWaitMs } from '../../deadlines';
import { TYPED_NAMES } from '../../../src/app/typedNames';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../../scripts/cli-build.mjs';
import { childClosed, childDeadline, childGroup } from '../../processChild';
import { processPollDeadline, processWorkRemaining } from '../../processChildLadder';
import { noted } from '../../../src/ports/errorNotes';

// Leave time for child termination and delivery of the named error before Vitest reports a generic timeout.
const reportReserveMs = 1_000;

/** Use the remaining test time, with a shorter limit only for a wait that has its own deadline. */
export function proofWait(message: string, limit = Infinity) {
  const managed = processWorkRemaining();
  if (managed !== undefined) return { timeout: wholeWaitMs(Math.min(limit, managed)), interval: 500, message };
  // Default-budget callers still use the pre-migration wait contract.
  const task = TestRunner.getCurrentTest();
  const started = task?.result?.startTime;
  const outer = task?.timeout ?? processTimeout;
  const remaining = started === undefined ? outer : started + outer - Date.now();
  return { timeout: wholeWaitMs(Math.min(limit, remaining - reportReserveMs)), interval: 500, message };
}

export type Run = { code: number; stdout: string; stderr: string };

/** Build the program with the scripted model (or another script file) into a new folder under out/. */
export async function buildProofProgram(
  script = 'tests/cli/proof/standIn.ts', options: { observeStopProof?: boolean } = {},
): Promise<{ dir: string; file: string }> {
  mkdirSync('out', { recursive: true });
  const dir = mkdtempSync(path.resolve('out/cli-proof-'));
  await buildCli(dir, { realModel: false, standIn: path.resolve(script), ...options });
  return { dir, file: path.join(dir, 'punchlist.mjs') };
}

/** The typed name a command line runs: the longest leading words that spell a name or an alias in the table. */
export function typedNameOf(argv: readonly string[]): string | undefined {
  const spellings = TYPED_NAMES.flatMap((row) => [row.name, ...row.aliases].map((spelling) => [spelling, row.name]));
  const matches = spellings.filter(([spelling]) => spelling.split(' ').every((word, at) => argv[at] === word));
  return matches.sort((a, b) => b[0].length - a[0].length)[0]?.[1];
}

type Terminal = { code: number | null; out: string };

/** One profile of the program: its own install folder, so nothing touches the person's own. */
export function profile(
  file: string, home: string, env: Record<string, string> = {},
) {
  const options = { ...childGroup, env: { ...process.env, PUNCHLIST_HOME: home, ...env } };
  const run = async (argv: string[], input = ''): Promise<Run> => {
    const what = `the CLI command ${typedNameOf(argv) ?? argv[0]} to exit`;
    const child = spawn(process.execPath, [file, ...argv], options);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const result = childDeadline(child, childClosed(child), what, proofWait(what).timeout);
    child.stdin.end(input);
    const [code] = await result;
    return { code: code ?? 1, stdout, stderr };
  };
  /** Run a command with --format json and return its parsed envelope. */
  const json = async (...argv: string[]) => {
    const result = await run([...argv, '--format', 'json']);
    return { ...result, body: result.stdout.trim() ? JSON.parse(result.stdout) : undefined };
  };
  /**
   * Run a command at a terminal, as a person does: each answer is typed when the program asks for it. The program
   * treats a standard input that says it is a terminal as one, so a preload makes the piped input say so (no pty is
   * needed, which also keeps this working on Windows).
   */
  const terminal = async (answers: string[], ...argv: string[]): Promise<Terminal> => {
    const preload = path.join(path.dirname(file), 'terminal.cjs');
    const says = (stream: string) => `Object.defineProperty(process.${stream}, 'isTTY', { value: true });\n`;
    // questions are asked on stderr, so it must say it is a terminal too
    writeFileSync(preload, says('stdin') + says('stderr'));
    const child = spawn(process.execPath, ['-r', preload, file, ...argv], options);
    const waiting = [...answers];
    let out = '';
    let asked = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    // questions are written to stderr, so a redirected stdout cannot hide them
    child.stderr.on('data', (chunk) => {
      out += chunk;
      asked += chunk;
      // a question ends in a colon or a choice, then waits for the line
      if (/(: |\[y\/N\] )$/.test(asked) && waiting.length > 0) child.stdin.write(`${waiting.shift()}\n`);
    });
    const what = `the terminal command ${typedNameOf(argv) ?? argv[0]} to exit`;
    const [code] = await childDeadline(child, childClosed(child), what, proofWait(what).timeout);
    return { code, out };
  };
  return { run, json, terminal, home };
}

/** The program starts its host and leaves it running, so a test stops the hosts started under its folder. */
export async function stopHostsUnder(folder: string) {
  const run = promisify(execFile);
  const what = `the proof host under ${folder} to stop`;
  const timeout = proofWait(what, 5_000).timeout;
  const execute = (file: string, args: string[]) => run(file, args, { timeout, killSignal: 'SIGKILL' });
  if (process.platform === 'win32') {
    const match = `$_.CommandLine -like '*${folder}*' -and $_.ProcessId -ne $PID`;
    const kill = 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force }';
    const command = `Get-CimInstance Win32_Process | Where-Object { ${match} } | ${kill}`;
    await execute('powershell', ['-NoProfile', '-Command', command]).catch((error) =>
      noted(error, 'a failure this test lets happen'),
    );
    return;
  }
  await execute('pkill', ['-f', folder]).catch((error) => noted(error, 'a failure this test lets happen'));
  await waitForHostsToExit(execute, folder);
}

/** A host now drains on SIGTERM, so wait for its exit before the folder is removed; end it hard past 20 s. */
export async function waitForHostsToExit(execute: (file: string, args: string[]) => Promise<unknown>, folder: string) {
  const end = Date.now() + proofWait('proof hosts to drain', 20_000).timeout;
  while (Date.now() < end) {
    const running = await execute('pgrep', ['-f', folder]).then(
      () => true,
      (error) => {
        noted(error, 'pgrep finds no host');
        return false;
      },
    );
    if (!running) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await execute('pkill', ['-9', '-f', folder]).catch((error) => noted(error, 'a failure this test lets happen'));
}

function proofPollTiming(what: string) {
  const managed = processPollDeadline();
  const { timeout, interval } = proofWait(what);
  if (managed) return { ...managed, interval };
  return {
    interval,
    read: <T>(run: () => T): T => run(),
    atReport(run: () => void) {
      const timer = setTimeout(run, timeout);
      return () => clearTimeout(timer);
    },
    workLeft: () => Infinity,
    pause: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}

/** Run `read` until `done` accepts what it returned (the program has no wait of its own for background work). */
export async function until<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean) {
  const deadline = proofPollTiming(what);
  let last: T | undefined;
  let expired = false;
  let cancel = () => {};
  const late = new Promise<never>((_resolve, reject) => {
    cancel = deadline.atReport(() => {
      expired = true;
      const observed = JSON.stringify(last)?.slice(0, 600) ?? 'no reply';
      reject(new Error(`Timed out waiting for ${what} (last observed: ${observed})`));
    });
  });
  const workLeft = () => expired ? 0 : deadline.workLeft() ?? 0;
  const poll = async () => {
    while (workLeft()) {
      try {
        last = await deadline.read(read);
      } catch (error) {
        if (workLeft()) throw error;
        noted(error, `a status read cut off while waiting for ${what}`);
        break;
      }
      const pause = Math.min(deadline.interval, workLeft());
      if (pause === 0) break;
      if (done(last)) return last;
      await deadline.pause(pause);
    }
    return late;
  };
  try {
    return await Promise.race([poll(), late]);
  } finally {
    cancel();
  }
}
