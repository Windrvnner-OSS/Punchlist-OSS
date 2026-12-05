// The built `punchlist` program, run as separate processes in a fresh profile (#1739).
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { TYPED_NAMES } from '../../../src/app/typedNames';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../../scripts/cli-build.mjs';

export type Run = { code: number; stdout: string; stderr: string };

/** Build the program with the scripted model into a new folder under out/, and return its entry file. */
export async function buildProofProgram(): Promise<{ dir: string; file: string }> {
  mkdirSync('out', { recursive: true });
  const dir = mkdtempSync(path.resolve('out/cli-proof-'));
  await buildCli(dir, { realModel: false, standIn: path.resolve('tests/cli/proof/standIn.ts') });
  return { dir, file: path.join(dir, 'punchlist.mjs') };
}

/** The typed name a command line runs: the longest leading words that spell a name or an alias in the table. */
export function typedNameOf(argv: readonly string[]): string | undefined {
  const spellings = TYPED_NAMES.flatMap((row) => [row.name, ...row.aliases].map((spelling) => [spelling, row.name]));
  const matches = spellings.filter(([spelling]) => spelling.split(' ').every((word, at) => argv[at] === word));
  return matches.sort((a, b) => b[0].length - a[0].length)[0]?.[1];
}

/** One profile of the program: its own install folder, so nothing touches the person's own. */
export function profile(
  file: string, home: string, env: Record<string, string> = {}, invoked = new Set<string>(),
) {
  const run = (argv: string[], input = ''): Promise<Run> => new Promise((resolve) => {
    const name = typedNameOf(argv);
    const child = execFile('node', [file, ...argv], { env: { ...process.env, PUNCHLIST_HOME: home, ...env },
      maxBuffer: 1 << 28 },
      (error, stdout, stderr) => {
        const code = error ? ((error as { code?: number }).code ?? 1) : 0;
        // a command counts as run when it did its work or is waiting for its approval
        if (name && (code === 0 || code === 3)) invoked.add(name);
        resolve({ code, stdout, stderr });
      });
    child.stdin?.end(input);
  });
  /** Run a command with --format json and return its parsed envelope. */
  const json = async (...argv: string[]) => {
    const result = await run([...argv, '--format', 'json']);
    return { ...result, body: result.stdout.trim() ? JSON.parse(result.stdout) : undefined };
  };
  /** Run a command on a terminal, as a person does, typing each answer the program asks for in turn. */
  const terminal = (answers: string[],
    ...argv: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const name = typedNameOf(argv);
    const command = ['node', file, ...argv].join(' ');
    const child = spawn('script', ['-qec', command, '/dev/null'], { env: { ...process.env, PUNCHLIST_HOME: home,
      ...env } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    for (const [at, answer] of answers.entries()) setTimeout(() => child.stdin.write(`${answer}\n`), 3000 + at * 2000);
    const giveUp = setTimeout(() => child.kill(), 30000);
    child.on('close', (code) => {
      clearTimeout(giveUp);
      if (name && code === 0) invoked.add(name);
      resolve({ code, out });
    });
  });
  return { run, json, terminal, home, invoked };
}

/** The program starts its host and leaves it running, so a test stops the hosts started under its folder. */
export async function stopHostsUnder(folder: string) {
  const execute = promisify(execFile);
  if (process.platform === 'win32') {
    const match = `$_.CommandLine -like '*${folder}*' -and $_.ProcessId -ne $PID`;
    const kill = 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force }';
    const command = `Get-CimInstance Win32_Process | Where-Object { ${match} } | ${kill}`;
    await execute('powershell', ['-NoProfile', '-Command', command]).catch(() => undefined);
    return;
  }
  await execute('pkill', ['-f', folder]).catch(() => undefined);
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
