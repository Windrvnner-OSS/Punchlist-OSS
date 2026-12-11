// What a crashed or killed run leaves behind is removed at the next start, and nothing else is ever touched.
import { processDeadlines } from '../setup/processDeadlines';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sweepLeftovers } from '../../src/backend/leftovers';
import { makeStagingFolder, temporaryFileName } from '../../src/backend/temporaryFile.mjs';
import { makeZombie } from './zombieProcess';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

let root = '';
const DEAD = 2_147_483_000; // a pid no process has
const alive = (pid: number) => pid !== DEAD;
const here = (name: string) => path.join(root, name);

function put(name: string, text = 'data') {
  const at = here(name);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, text);
  return at;
}

/** The name of a working file as a process with another pid made it. */
function left(target: string, pid = DEAD, extension = '.tmp') {
  const name = path.basename(temporaryFileName(target, extension));
  return name.replace(`.${process.pid}-`, `.${pid}-`);
}

const names = (dir = root) => fs.readdirSync(dir).sort();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'leftovers-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('sweeping what a run that ended left behind', () => {
  it('removes the working files of a gone process at any depth and keeps the real files beside them', async () => {
    put('settings.json');
    put(left('settings.json'));
    put(left('doc.pdf', DEAD, '.part'));
    put(`work/in/${left('a.pdf')}`);
    put('work/in/a.pdf');
    expect(await sweepLeftovers(root, { alive })).toBe(3);
    expect(names()).toEqual(['settings.json', 'work']);
    expect(names(here('work/in'))).toEqual(['a.pdf']);
  });

  it.skipIf(process.platform !== 'linux')('removes the working file of an ended, uncollected process', async () => {
    const zombie = await makeZombie();
    const file = put(left('settings.json', zombie.pid));
    expect(await sweepLeftovers(root)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    await zombie.reap();
  });

  it('keeps the working file of a running process, such as another command writing right now', async () => {
    const mine = put(path.basename(temporaryFileName(here('cli.json'))));
    expect(await sweepLeftovers(root, { alive })).toBe(0);
    expect(fs.existsSync(mine)).toBe(true);
  });

  it("never removes a file that only looks like one: a person's own files and half-matching names", async () => {
    const keep = [
      'report.tmp',
      'export.xlsx.part',
      'Q3 model (draft).tmp',
      'punchlist-staging-x',
      `x.${DEAD}-notauuid.tmp`,
      `x.${DEAD}-00000000-0000-0000-0000-000000000000.tmp`,
      `x.${DEAD}-${randomUUID()}.xlsx`,
      `x.${DEAD}-${randomUUID()}.tmp.bak`,
      `y.abc-${randomUUID()}.tmp`,
    ];
    for (const name of keep) put(name);
    expect(await sweepLeftovers(root, { alive })).toBe(0);
    expect(names()).toEqual([...keep].sort());
  });

  it('removes a staging folder with the copies in it, and leaves one a running process owns', async () => {
    const made = makeStagingFolder(root);
    fs.writeFileSync(path.join(made, 'copy.docx'), 'copy');
    const gone = here(path.basename(made).replace(`-${process.pid}-`, `-${DEAD}-`));
    fs.renameSync(made, gone);
    const mine = makeStagingFolder(root);
    expect(await sweepLeftovers(root, { alive })).toBe(1);
    expect(names()).toEqual([path.basename(mine)]);
  });

  it("in a shared folder, removes only this install's staging folders and no file", async () => {
    const ours = here(`punchlist-staging-pc1.${DEAD}-abc123`);
    const theirs = here(`punchlist-staging-pc2.${DEAD}-abc123`);
    fs.mkdirSync(ours);
    fs.mkdirSync(theirs);
    const file = path.basename(put(left('x.json')));
    expect(await sweepLeftovers(root, { alive, owner: 'pc1' })).toBe(1);
    expect(names()).toEqual([path.basename(theirs), file].sort());
  });

  it('does not look below the depth it was given, and does not follow a link out of the folder', async () => {
    put(`a/${left('x.json')}`);
    const deep = put(`a/b/${left('y.json')}`);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    const linked = left('z.json');
    fs.writeFileSync(path.join(outside, linked), '');
    fs.symlinkSync(outside, here('link'));
    expect(await sweepLeftovers(root, { alive, depth: 2 })).toBe(1);
    expect(fs.existsSync(deep)).toBe(true);
    expect(names(outside)).toEqual([linked]);
    fs.rmSync(outside, { recursive: true });
  });

  it('does not enter a folder it was told to skip', async () => {
    const shared = put(`shared/${left('x.json')}`);
    put(left('y.json'));
    expect(await sweepLeftovers(root, { alive, skip: [here('shared')] })).toBe(1);
    expect(fs.existsSync(shared)).toBe(true);
  });

  it('does not remove an ancestor of an excluded folder, but still cleans an unrelated sibling', async () => {
    const staging = `punchlist-staging-${DEAD}-abc123`;
    const journal = put(`${staging}/team/changes-team.jsonl`);
    put(left('local.json'));
    expect.soft(await sweepLeftovers(root, { alive, skip: [here(`${staging}/team`)] })).toBe(1);
    expect(fs.readFileSync(journal, 'utf8')).toBe('data');
  });

  it('does not sweep a root inside the excluded folder', async () => {
    const journal = put(`shared/inner/${left('changes-team.jsonl')}`);
    expect.soft(await sweepLeftovers(here('shared/inner'), { alive, skip: [here('shared')] })).toBe(0);
    expect(fs.readFileSync(journal, 'utf8')).toBe('data');
  });

  it.each(['prefix', 'target'])('keeps an ancestor introduced by a directory alias %s', async (kind) => {
    const staging = `punchlist-staging-${DEAD}-abc123`;
    const scratch = here('scratch');
    fs.mkdirSync(path.join(scratch, staging), { recursive: true });
    put('real-team/changes-team.jsonl');
    fs.symlinkSync(scratch, here('alias'), 'junction');
    fs.symlinkSync(here('real-team'), path.join(scratch, staging, 'team'), 'junction');
    const throughPrefix = here(`alias/${staging}/team`);
    const throughTarget = here('configured');
    fs.symlinkSync(path.join(scratch, staging, 'team'), throughTarget, 'junction');
    const shared = kind === 'prefix' ? throughPrefix : throughTarget;
    put(`scratch/${left('local.json')}`);

    expect.soft(await sweepLeftovers(here('alias'), { alive, skip: [shared] })).toBe(1);
    expect(fs.readFileSync(path.join(shared, 'changes-team.jsonl'), 'utf8')).toBe('data');
  });

  it('protects a shared folder whose alias changes during a sweep', async () => {
    const staging = `temp/punchlist-staging-${DEAD}-abc123`;
    const journal = put(`${staging}/team/changes-team.jsonl`);
    fs.mkdirSync(here('old-team'));
    fs.symlinkSync(here('old-team'), here('shared'), 'junction');
    const sweep = sweepLeftovers(here('temp'), { alive, skip: [here('shared')], depth: 1 });
    fs.unlinkSync(here('shared'));
    fs.symlinkSync(here(`${staging}/team`), here('shared'), 'junction');
    expect.soft(await sweep).toBe(0);
    expect(fs.readFileSync(journal, 'utf8')).toBe('data');
  });

  it('leaves what another user made, which it could not remove anyway', async () => {
    const theirs = put(left('a.json'));
    const mine = put(left('b.json'));
    const real = fs.promises.lstat;
    fs.promises.lstat = (async (p: fs.PathLike) => {
      const stat = await real(p);
      return String(p) === theirs ? Object.assign(stat, { uid: (process.getuid?.() ?? 0) + 1 }) : stat;
    }) as typeof fs.promises.lstat;
    try {
      expect(await sweepLeftovers(root, { alive })).toBe(1);
    } finally {
      fs.promises.lstat = real;
    }
    expect(fs.existsSync(theirs)).toBe(true);
    expect(fs.existsSync(mine)).toBe(false);
  });

  it('reports a leftover it cannot remove with its real error, and goes on with the rest', async () => {
    const stuck = path.basename(put(left('a.json')));
    put(left('b.json'));
    const seen: string[] = [];
    const real = fs.promises.rm;
    fs.promises.rm = (async (p: fs.PathLike) => {
      if (String(p).endsWith(stuck)) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return real(p, { force: true });
    }) as typeof fs.promises.rm;
    try {
      const report = (p: string, error: unknown) => seen.push(`${path.basename(p)} ${(error as Error).message}`);
      expect(await sweepLeftovers(root, { alive, report })).toBe(1);
    } finally {
      fs.promises.rm = real;
    }
    expect(seen).toEqual([`${stuck} EBUSY: resource busy`]);
    expect(names()).toEqual([stuck]);
  });

  it('sweeps a folder of 200 working files among 3,000 real files without touching a real one', async () => {
    for (let i = 0; i < 3000; i++) put(`deal/doc-${i}.pdf`);
    for (let i = 0; i < 200; i++) put(`deal/${left(`doc-${i}.pdf`)}`);
    expect(await sweepLeftovers(root, { alive })).toBe(200);
    expect(fs.readdirSync(here('deal'))).toHaveLength(3000);
  });

  it('ends at the next entry once the host is stopping', async () => {
    for (let i = 0; i < 20; i++) put(left(`doc-${i}.pdf`));
    const stop = new AbortController();
    stop.abort();
    expect(await sweepLeftovers(root, { alive, stop: stop.signal })).toBe(0);
    expect(fs.readdirSync(root)).toHaveLength(20);
  });

  it('reads a missing folder as nothing to do', async () => {
    expect(await sweepLeftovers(here('nothing'), { alive })).toBe(0);
  });
});
