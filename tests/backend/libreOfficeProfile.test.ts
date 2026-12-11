// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { endLeftovers, holdFolder, processesUsing, sweepCopies } from '../../src/backend/libreOfficeProfile';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { makeZombie } from './zombieProcess';
import { libreOfficeConverter } from '../../src/backend/libreOfficeConverter';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

const roots: string[] = [];
const children: ChildProcess[] = [];
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-test-'));
  roots.push(dir);
  return path.join(dir, 'lo');
};
/** a pid that belonged to a process that has ended */
const deadPid = async (): Promise<number> => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const [code] = await once(child, 'exit');
  expect(code).toBe(0);
  expect(child.pid).toBeDefined();
  return child.pid as number;
};
/** waits until the processes carrying the profile argument are running */
const running = async (url: string, count: number) => {
  const end = Date.now() + 10000;
  while (processesUsing(url).length < count && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(processesUsing(url)).toHaveLength(count);
};
/** a process whose command line carries `argument`, as LibreOffice's carries its profile */
function carrying(argument: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', argument], { stdio: 'ignore' });
  children.push(child);
  return child;
}
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const named = (profile: string, pid: number, slot: number) => `${profile}-${pid}-${slot}`;

async function expectLockedStaleProfileRecovery(profile: string, stale: string, otherDead?: string): Promise<void> {
  const busy = Object.assign(new Error('EBUSY: stale settings folder is locked'), { code: 'EBUSY' });
  let locked = true;
  const real = fs.rmSync;
  const refuse = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (String(target) === stale && locked) throw busy;
    return real(target, options);
  });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  const removalNote = { what: 'removing a settings folder of an ended process', text: busy.message };
  try {
    const runs = await Promise.allSettled([holdFolder(profile), holdFolder(profile)]);
    for (const run of runs) {
      if (run.status === 'fulfilled') run.value.free();
    }
    const folders = runs.map((run) => {
      if (run.status === 'rejected') throw run.reason;
      return run.value.folder;
    });
    expect(folders.sort()).toEqual([named(profile, process.pid, 2), named(profile, process.pid, 3)]);
    expect(fs.existsSync(stale)).toBe(true);
    if (otherDead !== undefined) expect(fs.existsSync(otherDead)).toBe(false);
    expect(refuse).toHaveBeenCalledWith(stale, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    expect(notes).toEqual([removalNote]);

    const retry = await holdFolder(profile);
    retry.free();
    expect(retry.folder).not.toBe(stale);
    expect(notes).toEqual([removalNote, removalNote]);
    locked = false;
    const recovered = await holdFolder(profile);
    recovered.free();
    expect(fs.existsSync(stale)).toBe(false);
    expect(notes).toEqual([removalNote, removalNote]);
  } finally {
    installErrorNotes(undefined);
    refuse.mockRestore();
  }
}

describe('a settings folder belongs to the process named in its folder name', () => {
  it('keeps profile listing errors distinct from an empty settings directory', async () => {
    const profile = scratch();
    const denied = Object.assign(new Error('profile listing denied'), { code: 'EACCES' });
    const list = vi.spyOn(fs, 'readdirSync').mockImplementationOnce(() => { throw denied; });
    try {
      await expect(holdFolder(profile)).rejects.toMatchObject({ cause: denied });
    } finally {
      list.mockRestore();
    }
  });

  it('two runs at once get two folders and a freed folder is reused', async () => {
    const profile = scratch();
    const first = await holdFolder(profile);
    const second = await holdFolder(profile);
    expect(first.folder).toBe(named(profile, process.pid, 1));
    expect(second.folder).toBe(named(profile, process.pid, 2));
    first.free();
    const again = await holdFolder(profile);
    expect(again.folder).toBe(first.folder);
    again.free();
    second.free();
  });

  it('a folder of an ended process is removed and this process makes its own', async () => {
    const profile = scratch();
    const old = named(profile, await deadPid(), 1);
    fs.mkdirSync(path.join(old, 'user'), { recursive: true });
    const held = await holdFolder(profile);
    expect(held.folder).toBe(named(profile, process.pid, 1));
    expect(fs.existsSync(old)).toBe(false);
    held.free();
  });

  it('does not remove an ended profile that contains the shared folder', async () => {
    const profile = scratch();
    const shared = path.join(named(profile, 2_147_483_000, 1), 'team');
    const journal = path.join(shared, 'changes-team.jsonl');
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(journal, 'saved work');
    const held = await holdFolder(profile, shared);
    try {
      expect(fs.readFileSync(journal, 'utf8')).toBe('saved work');
    } finally {
      held.free();
    }
  });

  it('does not reuse a profile whose user directory links to the shared folder', async () => {
    const profile = scratch();
    const shared = `${profile}-team`;
    fs.mkdirSync(shared);
    const first = await holdFolder(profile, shared);
    first.free();
    fs.symlinkSync(shared, path.join(first.folder, 'user'), 'junction');
    const held = await holdFolder(profile, shared);
    try {
      expect(held.folder).not.toBe(first.folder);
    } finally {
      held.free();
    }
  });

  it.skipIf(process.platform !== 'linux')('a folder of an ended process not yet collected is removed', async () => {
    const profile = scratch();
    const zombie = await makeZombie();
    const old = named(profile, zombie.pid, 1);
    fs.mkdirSync(path.join(old, 'user'), { recursive: true });
    const held = await holdFolder(profile);
    expect(fs.existsSync(old)).toBe(false);
    held.free();
    await zombie.reap();
  });

  it('a folder with this process\'s number that it did not make is an earlier process\'s and is removed', async () => {
    const profile = scratch();
    const earlier = named(profile, process.pid, 1);
    fs.mkdirSync(path.join(earlier, 'user'), { recursive: true });
    fs.writeFileSync(path.join(earlier, 'user', 'old.txt'), 'old');
    const held = await holdFolder(profile);
    expect(held.folder).toBe(earlier);
    expect(fs.existsSync(path.join(earlier, 'user', 'old.txt'))).toBe(false);
    held.free();
  });

  it('skips and retries a locked stale folder without a leftover process', async () => {
    const profile = scratch();
    const stale = named(profile, process.pid, 1);
    fs.mkdirSync(stale);
    await expectLockedStaleProfileRecovery(profile, stale);
  });

  it('a folder of a process that is still running is left alone', async () => {
    const profile = scratch();
    const other = carrying('x');
    const theirs = named(profile, other.pid as number, 1);
    fs.mkdirSync(theirs, { recursive: true });
    const held = await holdFolder(profile);
    expect(held.folder).toBe(named(profile, process.pid, 1));
    expect(fs.existsSync(theirs)).toBe(true);
    held.free();
  });
});

describe('a folder that cannot be made', () => {
  it('is an error, not a reason to count up for ever', async () => {
    const profile = path.join(scratch(), 'x'.repeat(252));
    await expect(holdFolder(profile)).rejects.toThrow(/ENAMETOOLONG/);
  });
});

describe('runs that start together', () => {
  it('never get one folder', async () => {
    const profile = scratch();
    const runs = await Promise.all([holdFolder(profile), holdFolder(profile), holdFolder(profile)]);
    expect(new Set(runs.map((run) => run.folder)).size).toBe(3);
    for (const run of runs) run.free();
  });
});

describe.skipIf(process.platform !== 'linux')('leftover LibreOffice processes of an ended owner\'s folder', () => {
  it('end before the folder is removed; other profiles\' processes are not touched', async () => {
    const profile = scratch();
    const old = named(profile, await deadPid(), 1);
    fs.mkdirSync(old, { recursive: true });
    carrying(`-env:UserInstallation=${pathToFileURL(old).href}`);
    carrying(`-env:UserInstallation=${pathToFileURL(old).href}`);
    const unrelated = carrying(`-env:UserInstallation=${pathToFileURL(`${old}-other`).href}`);
    await running(pathToFileURL(old).href, 2);
    const held = await holdFolder(profile);
    expect(unrelated.exitCode).toBeNull();
    expect(processesUsing(pathToFileURL(old).href)).toEqual([]);
    expect(fs.existsSync(old)).toBe(false);
    held.free();
  });

  it('a call never removes a folder another call took while it waited for leftovers to end', async () => {
    const profile = scratch();
    const earlier = named(profile, process.pid, 1);
    fs.mkdirSync(earlier, { recursive: true });
    carrying(`-env:UserInstallation=${pathToFileURL(earlier).href}`);
    await running(pathToFileURL(earlier).href, 1);
    const [first, second] = await Promise.all([holdFolder(profile), holdFolder(profile)]);
    expect(first.folder).not.toBe(second.folder);
    expect(fs.existsSync(first.folder)).toBe(true);
    expect(fs.existsSync(second.folder)).toBe(true);
    first.free();
    second.free();
  });

  it('a folder being cleaned is not handed to another call, so its new process is never killed', async () => {
    const profile = scratch();
    const earlier = named(profile, process.pid, 1);
    fs.mkdirSync(earlier, { recursive: true });
    carrying(`-env:UserInstallation=${pathToFileURL(earlier).href}`);
    await running(pathToFileURL(earlier).href, 1);
    let replacement: ChildProcess | undefined;
    const cleaning = holdFolder(profile);
    const other = holdFolder(profile).then((held) => {
      replacement = carrying(`-env:UserInstallation=${pathToFileURL(held.folder).href}`);
      return held;
    });
    const [first, second] = await Promise.all([cleaning, other]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(replacement?.exitCode).toBeNull();
    expect(replacement?.signalCode).toBeNull();
    first.free();
    second.free();
  });

  it.each(['first', 'last'])('an unremovable folder is never handed out as idle (listed %s)', async (order) => {
    const profile = scratch();
    const stale = named(profile, process.pid, 1);
    fs.mkdirSync(stale, { recursive: true });
    const otherDead = named(profile, await deadPid(), 1);
    fs.mkdirSync(otherDead, { recursive: true });
    carrying(`-env:UserInstallation=${pathToFileURL(stale).href}`);
    carrying(`-env:UserInstallation=${pathToFileURL(otherDead).href}`);
    await Promise.all([running(pathToFileURL(stale).href, 1), running(pathToFileURL(otherDead).href, 1)]);
    const read = fs.readdirSync;
    const listing = vi.spyOn(fs, 'readdirSync').mockImplementation(((folder: fs.PathLike, options?: never) => {
      const names = read(folder, options);
      if (folder !== path.dirname(profile) || options !== undefined) return names;
      const others = names.filter((name) => name !== path.basename(stale));
      if (!names.includes(path.basename(stale))) return others;
      return order === 'first' ? [path.basename(stale), ...others] : [...others, path.basename(stale)];
    }) as typeof fs.readdirSync);
    try {
      await expectLockedStaleProfileRecovery(profile, stale, otherDead);
    } finally {
      listing.mockRestore();
    }
  });

  it('keeps a stale folder when its leftover cannot be stopped and retries on the next call', async () => {
    const profile = scratch();
    const stale = named(profile, process.pid, 1);
    fs.mkdirSync(stale);
    const url = pathToFileURL(stale).href;
    const child = carrying(`-env:UserInstallation=${url}`);
    await running(url, 1);
    expect(processesUsing(url)).toEqual([child.pid]);

    const stopFailure = Object.assign(new Error('EPERM: cannot stop leftover LibreOffice'), { code: 'EPERM' });
    const kill = process.kill;
    const refuse = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === child.pid && signal === 'SIGKILL') throw stopFailure;
      return kill(pid, signal);
    });
    const removal = vi.spyOn(fs, 'rmSync');
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    const stopNote = { what: 'stopping LibreOffice left by an ended process', text: stopFailure.message };
    try {
      for (const expectedNotes of [[stopNote], [stopNote, stopNote]]) {
        const held = await holdFolder(profile);
        held.free();
        expect(held.folder).toBe(named(profile, process.pid, 2));
        expect(notes).toEqual(expectedNotes);
        expect(fs.existsSync(stale)).toBe(true);
        expect(removal.mock.calls.some(([target]) => target === stale)).toBe(false);
      }

      refuse.mockRestore();
      const recovered = await holdFolder(profile);
      recovered.free();
      expect(fs.existsSync(stale)).toBe(false);
      expect(notes).toEqual([stopNote, stopNote]);
    } finally {
      refuse.mockRestore();
      removal.mockRestore();
      installErrorNotes(undefined);
    }
  });

  it('finds only processes whose command line has the exact profile argument', async () => {
    const url = pathToFileURL(scratch()).href;
    const exact = carrying(`-env:UserInstallation=${url}`);
    carrying(`-env:UserInstallation=${url}-2`);
    await running(url, 1);
    expect(processesUsing(url)).toEqual([exact.pid]);
  });

  it('a process that cannot be ended is an error naming it and the folder', async () => {
    const folder = scratch();
    const stuck = carrying(`-env:UserInstallation=${pathToFileURL(folder).href}`);
    await running(pathToFileURL(folder).href, 1);
    await expect(endLeftovers(folder, { kill: () => undefined, waitMs: 200 }))
      .rejects.toThrow(new RegExp(`process ${stuck.pid} did not end`));
  });
});

it('cleans only generated copy files, not directories with the same names', () => {
  const folder = scratch();
  const nested = path.join(folder, 'punchlist-in.docx');
  const journal = path.join(nested, 'changes-team.jsonl');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(journal, 'saved work');
  const copy = path.join(folder, 'punchlist-in-2.docx');
  fs.writeFileSync(copy, 'copy');
  sweepCopies(folder);
  expect(fs.existsSync(copy)).toBe(false);
  expect(fs.readFileSync(journal, 'utf8')).toBe('saved work');
});

it.each(['basic/Standard/Punchlist.xba', 'basic/Standard/script.xlb', 'punchlist-job.txt',
  'punchlist-edit.txt', 'punchlist-done.txt'])(
  'does not overwrite a shared journal through a generated file alias at %s', async (name) => {
    const profile = scratch();
    const sharedPath = `${profile}-team`;
    fs.mkdirSync(sharedPath);
    const journal = path.join(sharedPath, 'changes-team.jsonl');
    const original = '{"record":"saved work"}\n';
    fs.writeFileSync(journal, original);
    const held = await holdFolder(profile, sharedPath);
    held.free();
    const user = path.join(held.folder, 'user');
    const settings = path.join(user, 'basic', 'Standard');
    fs.mkdirSync(settings, { recursive: true });
    if (name !== 'basic/Standard/script.xlb') {
      fs.writeFileSync(path.join(settings, 'script.xlb'), '</library:library>');
    } else {
      fs.writeFileSync(journal, original + '</library:library>');
    }
    fs.symlinkSync(journal, path.join(user, name), 'file');
    const source = `${profile}.csv`;
    fs.writeFileSync(source, 'amount\n10\n');
    const convert = libreOfficeConverter({ soffice: `${profile}-missing`, profile, sharedPath });
    const run = name === 'punchlist-edit.txt' || name === 'punchlist-done.txt'
      ? convert.edit!(source, 'Sheet1', [])
      : convert(source, path.dirname(profile), 'out.pdf');
    await expect.soft(run).rejects.toThrow('overlaps the Punchlist folder');
    const expected = name === 'basic/Standard/script.xlb' ? original + '</library:library>' : original;
    expect(fs.readFileSync(journal, 'utf8')).toBe(expected);
  },
);
