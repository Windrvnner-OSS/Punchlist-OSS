// What a crashed or killed run leaves behind is removed at the next start, and nothing else is ever touched.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { sweepLeftovers } from '../../src/backend/leftovers';
import { makeStagingFolder, temporaryFileName } from '../../src/backend/temporaryFile.mjs';

let root = '';
const DEAD = 2_147_483_000;                                                    // a pid no process has
const alive = (pid: number) => pid !== DEAD;
const put = (name: string, text = 'data') => { const at = path.join(root, name); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text); return at; };
const left = (target: string, pid = DEAD, ext = '.tmp') => path.basename(temporaryFileName(target, ext)).replace(`.${process.pid}-`, `.${pid}-`);
const names = (dir = root) => fs.readdirSync(dir).sort();
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'leftovers-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('sweeping what a run that ended left behind', () => {
  it('removes the working files of a process that is gone, at any depth, and keeps the real files beside them', async () => {
    put('settings.json'); put(left('settings.json')); put(left('doc.pdf', DEAD, '.part'));
    put(`work/in/${left('a.pdf')}`); put('work/in/a.pdf');
    expect(await sweepLeftovers(root, { alive })).toBe(3);
    expect(names()).toEqual(['settings.json', 'work']); expect(names(path.join(root, 'work', 'in'))).toEqual(['a.pdf']);
  });
  it('keeps the working file of a process that is still running, such as another command writing right now', async () => {
    const mine = put(path.basename(temporaryFileName(path.join(root, 'cli.json'))));
    expect(await sweepLeftovers(root, { alive })).toBe(0);
    expect(fs.existsSync(mine)).toBe(true);
  });
  it('never removes a file that only looks like one: a person\'s own files and half-matching names', async () => {
    const keep = ['report.tmp', 'export.xlsx.part', `x.${DEAD}-notauuid.tmp`, `x.${DEAD}-${randomUUID()}.xlsx`,
      `x.${DEAD}-${randomUUID()}.tmp.bak`, `y.abc-${randomUUID()}.tmp`, 'punchlist-staging-x', 'Q3 model (draft).tmp'];
    for (const name of keep) put(name);
    expect(await sweepLeftovers(root, { alive })).toBe(0);
    expect(names()).toEqual([...keep].sort());
  });
  it('removes a staging folder with the copies in it, and leaves one a running process owns', async () => {
    const dead = makeStagingFolder(root); fs.writeFileSync(path.join(dead, 'copy.docx'), 'copy');
    const gone = path.join(root, path.basename(dead).replace(`-${process.pid}-`, `-${DEAD}-`)); fs.renameSync(dead, gone);
    const mine = makeStagingFolder(root);
    expect(await sweepLeftovers(root, { alive })).toBe(1);
    expect(names()).toEqual([path.basename(mine)]);
  });
  it('in a shared folder, removes only the staging folders of this install and no file', async () => {
    const ours = path.join(root, `punchlist-staging-pc1.${DEAD}-abc123`); const theirs = path.join(root, `punchlist-staging-pc2.${DEAD}-abc123`);
    fs.mkdirSync(ours); fs.mkdirSync(theirs); const file = path.basename(put(left('x.json')));
    expect(await sweepLeftovers(root, { alive, owner: 'pc1' })).toBe(1);
    expect(names()).toEqual([path.basename(theirs), file].sort());
  });
  it('does not look below the depth it was given, and does not follow a link out of the folder', async () => {
    put(`a/${left('x.json')}`); const deep = put(`a/b/${left('y.json')}`);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')); const linked = left('z.json'); fs.writeFileSync(path.join(outside, linked), '');
    fs.symlinkSync(outside, path.join(root, 'link'));
    expect(await sweepLeftovers(root, { alive, depth: 2 })).toBe(1);
    expect(fs.existsSync(deep)).toBe(true);
    expect(names(outside)).toEqual([linked]); fs.rmSync(outside, { recursive: true });
  });
  it('reports a leftover it cannot remove with its real error, and goes on with the rest', async () => {
    const stuck = path.basename(put(left('a.json'))); put(left('b.json')); const seen: string[] = [];
    const real = fs.promises.rm;
    fs.promises.rm = (async (p: fs.PathLike) => { if (String(p).includes('a.json')) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }); return real(p, { force: true }); }) as typeof fs.promises.rm;
    try { expect(await sweepLeftovers(root, { alive, report: (p, e) => seen.push(`${path.basename(p)} ${(e as Error).message}`) })).toBe(1); }
    finally { fs.promises.rm = real; }
    expect(seen).toHaveLength(1); expect(seen[0]).toContain('EBUSY: resource busy'); expect(names()).toEqual([stuck]);
  });
  it('sweeps a folder of 200 working files and 3,000 real files without touching one real file', async () => {
    for (let i = 0; i < 3000; i++) put(`deal/doc-${i}.pdf`);
    for (let i = 0; i < 200; i++) put(`deal/${left(`doc-${i}.pdf`)}`);
    expect(await sweepLeftovers(root, { alive })).toBe(200);
    expect(fs.readdirSync(path.join(root, 'deal'))).toHaveLength(3000);
  });
  it('reads a missing folder as nothing to do', async () => {
    expect(await sweepLeftovers(path.join(root, 'nothing'), { alive })).toBe(0);
  });
  it('leaves what another user made, which it could not remove anyway', async () => {
    const theirs = put(left('a.json')); const mine = put(left('b.json'));
    const real = fs.promises.lstat;
    fs.promises.lstat = (async (p: fs.PathLike) => { const st = await real(p); return String(p) === theirs ? Object.assign(st, { uid: (process.getuid?.() ?? 0) + 1 }) : st; }) as typeof fs.promises.lstat;
    try { expect(await sweepLeftovers(root, { alive })).toBe(1); } finally { fs.promises.lstat = real; }
    expect(fs.existsSync(theirs)).toBe(true); expect(fs.existsSync(mine)).toBe(false);
  });
  it('does not enter a folder it was told to skip', async () => {
    const shared = put(`shared/${left('x.json')}`); put(left('y.json'));
    expect(await sweepLeftovers(root, { alive, skip: [path.join(root, 'shared')] })).toBe(1);
    expect(fs.existsSync(shared)).toBe(true);
  });
});
