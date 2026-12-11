// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runChild, startChild } from '../processChild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/libreOfficeConverter';
import { processesUsing } from '../../src/backend/libreOfficeProfile';
import { holdsProcess, processRunning, processStartTime } from '../../src/backend/processIdentity';
import { ownedCommand } from '../../src/backend/ownedCommand';
import { findSoffice } from '../../src/backend/soffice';
import { noted } from '../../src/ports/errorNotes';
import { expected } from '../../src/domain/errors';
import { processTimeout } from '../deadlines';

const roots: string[] = [];
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-test-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const alive = processRunning;
const until = async (done: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
  return done();
};
/** a program like soffice: a launcher that starts a long-running child of its own, and notes both pids */
const launcherSource = (pids: string, kidOptions: string) => `#!${process.execPath}
const { spawn } = require('node:child_process');
const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...process.argv.slice(2)],
  { stdio: 'ignore', ${kidOptions} });
require('fs').appendFileSync(${JSON.stringify(pids)}, process.pid + ' ' + kid.pid + '\\n');
setInterval(() => {}, 1000);
`;
/**
 * a script for an owner process that starts the command the way the converter does, then waits; the command is built
 * here, so the owner's pid (the argument after the shell's name) is put in by the script itself
 */
const ownerScript = (file: string, args: string[], detached: boolean) => `
const args = ${JSON.stringify(args)};
args[args.indexOf('sh', 6) + 1] = String(process.pid);
require('node:child_process').spawn(${JSON.stringify(file)}, args, { detached: ${detached}, stdio: 'ignore' });
setInterval(() => {}, 1000);`;
const convertA = async (soffice: string, dir: string, timeoutMs: number) => {
  const profile = path.join(dir, 'lo');
  const lo = libreOfficeConverter({ soffice, timeoutMs, profile });
  const file = path.join(dir, 'a.docx');
  fs.writeFileSync(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  return { profile, result: lo.changes!(file) };
};

function cleanOfficeProbe(directory: string) {
  for (const slot of [1, 2]) {
    const profile = pathToFileURL(path.join(directory, `lo-${process.pid}-${slot}`)).href;
    for (const pid of processesUsing(profile)) {
      const start = processStartTime(pid);
      // The exact fixture argument and the captured start time must both still match.
      if (!processesUsing(profile).includes(pid) || !holdsProcess(pid, start)) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        expected(error, 'ESRCH');
      }
    }
  }
}

describe.skipIf(process.platform !== 'linux')('LibreOffice ends with its owner', () => {
  it('a program that starts more programs is ended whole when its owner is killed', async () => {
    const dir = scratch();
    const pids = path.join(dir, 'pids.txt');
    const program = path.join(dir, 'program.js');
    fs.writeFileSync(program, launcherSource(pids, ''));
    const { file, args, detached } = ownedCommand(process.execPath, [program]);
    // an owner that starts it the way the converter does, then waits
    const owner = path.join(dir, 'owner.js');
    fs.writeFileSync(owner, ownerScript(file, args, detached));
    const running = startChild({
      name: 'the LibreOffice process owner', file: process.execPath, args: [owner], options: { stdio: 'ignore' },
    });
    expect(await until(() => fs.existsSync(pids))).toBe(true);
    const [launcher, kid] = fs.readFileSync(pids, 'utf8').trim().split(' ').map(Number);
    expect(alive(launcher) && alive(kid)).toBe(true);
    await running.stop('hard');
    expect(await until(() => !alive(launcher) && !alive(kid))).toBe(true);
  }, processTimeout);

  it('an overrun fails only once everything the program started is gone, even in a group of its own', async () => {
    const dir = scratch();
    const pids = path.join(dir, 'pids.txt');
    const fake = path.join(dir, 'soffice');
    // the child leaves the program's process group, as `soffice.bin` may
    fs.writeFileSync(fake, launcherSource(pids, 'detached: true'), { mode: 0o755 });
    const { profile, result } = await convertA(fake, dir, 1500);
    await expect(result).rejects.toThrow(/LibreOffice did not start|too long/);
    const lines = fs.readFileSync(pids, 'utf8').trim().split('\n').map((line) => line.split(' ').map(Number));
    expect(processesUsing(pathToFileURL(`${profile}-${process.pid}-1`).href)).toEqual([]);
    expect(lines.flat().some(alive)).toBe(false);
  }, processTimeout);

  it('a program that fails is reported with the exit status it gave', async () => {
    const dir = scratch();
    const fake = path.join(dir, 'soffice');
    fs.writeFileSync(fake, `#!${process.execPath}\nprocess.exit(139);\n`, { mode: 0o755 });
    const { result } = await convertA(fake, dir, 20000);
    await expect(result).rejects.toMatchObject({ cause: { message: 'exit 139' } });
  });

  it('a program that cannot be stopped keeps its settings folder from the next run', async () => {
    const dir = scratch();
    const pids = path.join(dir, 'pids.txt');
    const fake = path.join(dir, 'soffice');
    const withDiagnostic = launcherSource(pids, '').replace('\n', `\nconsole.error('diagnostic from the program');\n`);
    fs.writeFileSync(fake, withDiagnostic, { mode: 0o755 });
    const real = process.kill;
    let refused = false;
    const refuse = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid < 0 && signal === 'SIGKILL' && !refused) {
        refused = true;
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      }
      return real(pid, signal);
    });
    try {
      const { profile, result } = await convertA(fake, dir, 1000);
      await expect(result).rejects.toThrow(/could not be stopped: diagnostic from the program/);
      const again = await convertA(fake, dir, 1000);
      await expect(again.result).rejects.toThrow();
      const folders = fs.readdirSync(dir).filter((name) => name.startsWith('lo-'));
      expect(folders.sort()).toEqual([`lo-${process.pid}-1`, `lo-${process.pid}-2`]);
      expect(profile).toBe(path.join(dir, 'lo'));
    } finally {
      refuse.mockRestore();
      cleanOfficeProbe(dir);
    }
  }, processTimeout);

  it('an initialization that cannot be stopped ends the work, though its settings files exist', async () => {
    const dir = scratch();
    const pids = path.join(dir, 'pids.txt');
    const fake = path.join(dir, 'soffice');
    const makesSettings = launcherSource(pids, '').replace('\n', `
const arg = process.argv.find((a) => a.startsWith('-env:UserInstallation='));
const lib = require('path').join(require('url').fileURLToPath(arg.slice(22)), 'user', 'basic', 'Standard');
require('fs').mkdirSync(lib, { recursive: true });
require('fs').writeFileSync(require('path').join(lib, 'script.xlb'), '<library:library></library:library>');
`);
    fs.writeFileSync(fake, makesSettings, { mode: 0o755 });
    const real = process.kill;
    let refused = false;
    const refuse = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid < 0 && signal === 'SIGKILL' && !refused) {
        refused = true;
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      }
      return real(pid, signal);
    });
    try {
      const { result } = await convertA(fake, dir, 1000);
      await expect(result).rejects.toThrow(/could not be stopped/);
      expect(fs.readFileSync(pids, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      refuse.mockRestore();
      cleanOfficeProbe(dir);
    }
  }, processTimeout);

  it('a missing setpriv fails with the real error text', async () => {
    const dir = scratch();
    const fake = path.join(dir, 'soffice');
    fs.writeFileSync(fake, `#!${process.execPath}\n`, { mode: 0o755 });
    const path_ = process.env.PATH;
    process.env.PATH = dir;
    try {
      const { result } = await convertA(fake, dir, 20000);
      await expect(result).rejects.toMatchObject({ cause: { code: 'ENOENT', syscall: 'spawn setpriv' } });
    } finally {
      process.env.PATH = path_;
    }
  });
});

/** the soffice.bin processes of a settings folder (the launcher and its wrapper carry the same argument) */
const binaryUsing = (url: string) => processesUsing(url).filter((pid) => {
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'soffice.bin';
  } catch (error) { noted(error, 'a process that ended'); return false; }   // it ended while being looked at
});
const soffice = process.platform === 'linux' ? findSoffice() : null;

describe.skipIf(!soffice)('real LibreOffice ends with its owner', () => {
  it('no LibreOffice process of the settings folder is left after the owner is killed', async () => {
    const profile = path.join(scratch(), 'lo');
    const url = pathToFileURL(profile).href;
    const arguments_ = [`-env:UserInstallation=${url}`, '--headless', '--norestore', '--nologo',
      '--accept=socket,host=127.0.0.1,port=0;urp;'];
    const { file, args, detached } = ownedCommand(soffice as string, arguments_);
    const owner = path.join(path.dirname(profile), 'owner.js');
    fs.writeFileSync(owner, ownerScript(file, args, detached));
    const running = startChild({
      name: 'the LibreOffice process owner', file: process.execPath, args: [owner], options: { stdio: 'ignore' },
    });
    expect(await until(() => binaryUsing(url).length > 0, 30000)).toBe(true);
    await running.stop('hard');
    expect(await until(() => processesUsing(url).length === 0, 15000)).toBe(true);
  }, processTimeout);
});

describe('the command that starts LibreOffice', () => {
  it('is the program itself on Windows, where the job object and LibreOffice end it', () => {
    expect(ownedCommand('C:\\LO\\soffice.exe', ['--headless'], 'win32'))
      .toEqual({ file: 'C:\\LO\\soffice.exe', args: ['--headless'], detached: false });
  });

  it('asks the kernel on Linux to end the program\'s whole group, which it must lead', () => {
    const { file, args, detached } = ownedCommand('/usr/bin/soffice', ['--headless'], 'linux');
    expect(file).toBe('setpriv');
    expect(detached).toBe(true);
    expect(args.slice(0, 3)).toEqual(['--pdeathsig', 'TERM', '--']);
    expect(args.slice(-2)).toEqual(['/usr/bin/soffice', '--headless']);
  });

  it('does not start the program when its owner is already gone', async () => {
    const dir = scratch();
    const marker = path.join(dir, 'ran.txt');
    const started = async (owner: number) => {
      const { file, args } = ownedCommand('/bin/sh', ['-c', `echo ran > ${marker}`], 'linux', owner);
      const result = await runChild({ name: 'the production owner check', file, args, options: { stdio: 'ignore' } });
      return result.code;
    };
    // a pid that is not this process's: the wrapper's parent is not who it was told it belongs to
    expect(await started(process.pid + 1)).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(await started(process.pid)).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
  }, processTimeout);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
