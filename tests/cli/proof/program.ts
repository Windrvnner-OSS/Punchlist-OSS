// The built `punchlist` program, run as separate processes in a fresh profile (#1739).
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { TYPED_NAMES } from '../../../src/app/typedNames';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../../scripts/cli-build.mjs';
import { noted } from '../../../src/ports/errorNotes';
import { processTimeout } from '../../deadlines';

export type Run = { code: number; stdout: string; stderr: string };

/** Build the program with the scripted model (or another script file) into a new folder under out/. */
export async function buildProofProgram(
  script = 'tests/cli/proof/standIn.ts', proofPageSize?: number, proofCheckBatch?: number,
): Promise<{ dir: string; file: string }> {
  mkdirSync('out', { recursive: true });
  const dir = mkdtempSync(path.resolve('out/cli-proof-'));
  await buildCli(dir, { realModel: false, standIn: path.resolve(script), proofPageSize, proofCheckBatch });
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
  const run = (argv: string[], input = ''): Promise<Run> => new Promise((resolve) => {
    const child = execFile('node', [file, ...argv], { env: { ...process.env, PUNCHLIST_HOME: home, ...env },
      maxBuffer: 1 << 28 },
      (error, stdout, stderr) => {
        const code = error ? ((error as { code?: number }).code ?? 1) : 0;
        resolve({ code, stdout, stderr });
      });
    child.stdin?.end(input);
  });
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
  const terminal = (answers: string[], ...argv: string[]) => new Promise<Terminal>((resolve) => {
    const preload = path.join(path.dirname(file), 'terminal.cjs');
    const says = (stream: string) => `Object.defineProperty(process.${stream}, 'isTTY', { value: true });\n`;
    // questions are asked on stderr, so it must say it is a terminal too
    writeFileSync(preload, says('stdin') + says('stderr'));
    const options = { env: { ...process.env, PUNCHLIST_HOME: home, ...env } };
    const child = spawn('node', ['-r', preload, file, ...argv], options);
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
    const giveUp = setTimeout(() => child.kill(), 30000);
    child.on('close', (code) => {
      clearTimeout(giveUp);
      resolve({ code, out });
    });
  });
  return { run, json, terminal, home };
}

/** The program starts its host and leaves it running, so a test stops the hosts started under its folder. */
export async function stopHostsUnder(folder: string) {
  const execute = promisify(execFile);
  if (process.platform === 'win32') {
    const match = `$_.CommandLine -like '*${folder}*' -and $_.ProcessId -ne $PID`;
    const kill = 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force }';
    const command = `Get-CimInstance Win32_Process | Where-Object { ${match} } | ${kill}`;
    // A wedged query ends at the deadline with its own error, noted like any other failure this cleanup allows.
    await execute('powershell', ['-NoProfile', '-Command', command], { timeout: processTimeout }).catch((error) =>
      noted(error, 'a failure this test lets happen'),
    );
    return;
  }
  await execute('pkill', ['-f', folder]).catch((error) => noted(error, 'a failure this test lets happen'));
  await waitForHostsToExit(execute, folder);
}

/** A host now drains on SIGTERM, so wait for its exit before the folder is removed; end it hard past 20 s. */
export async function waitForHostsToExit(execute: (file: string, args: string[]) => Promise<unknown>, folder: string) {
  const end = Date.now() + 20_000;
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

/** Run `read` until `done` accepts what it returned (the program has no wait of its own for background work). */
export async function until<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 600)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
