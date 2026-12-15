// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { processTimeout } from '../deadlines';
import { tmp, put, csv, pc, folder, val, names, bar, setSkew } from './folderLookKit';

// The unread-folder API identifies a folder by full path, not only its display label.
function unreadPaths({ docs }: ReturnType<typeof pc>) {
  return docs.unread!('d1').map((entry) => entry.path);
}

it('a new file that is locked when the look reads it is read at a later look, though nothing else changed',
  async () => {
  const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 10; i++) put(vdr, `f${i}.csv`, csv(i));
  const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
  const locked = put(vdr, 'locked.csv', csv('open in Excel')); const real = fs.createReadStream;
  (fs as any).createReadStream = (f: any, ...a: any[]
    ) => { if (f === locked) { const { PassThrough } = require('node:stream');
    const s = new PassThrough();
    setTimeout(() => s.destroy(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })), 5);
    return s; }
    return (real as any)(f, ...a); };
  try { expect(val(await x.docs.freshen!('d1'))).toBe('running');
  await x.docs.settled('d1'); } finally { (fs as any).createReadStream = real; }
  expect(names(x.docs)).not.toContain('locked.csv');
  expect(val(await x.docs.freshen!('d1'))).toBe('running');
  await x.docs.settled('d1');
  // closed again: read
  expect(names(x.docs)).toContain('locked.csv'); expect(val(await x.docs.freshen!('d1'))).toBe('same');
}, processTimeout);

it(
  'a folder inside the data room that this person may not open: changes elsewhere are still read, and once ' +
  'it opens it is read',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 300; i++) put(vdr, `${String(i % 6).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
  // "03 Section" may not be listed, as for a person the data room's permissions keep out
  const realSync = fs.readdirSync, realAsync = fs.promises.readdir; let closed = true;
  const no = (p: unknown) => closed && typeof p === 'string' && p.endsWith(`${path.sep}03 Section`);
  const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
  (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err();
    return (realAsync as any)(p, ...a); };
  try {
    const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
    expect(names(x.docs)).toHaveLength(250);
    expect(val(await x.docs.freshen!('d1'))).toBe('same');
    // nothing changed: nothing read, the closed folder is not a change
    put(vdr, '05 Section/Model audit report.csv', csv('audit'));
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
    expect(names(x.docs)).toContain('05 Section/Model audit report.csv'); expect(names(x.docs)).toHaveLength(251);
    closed = false;
    // it opens: its files are read
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
    expect(names(x.docs)).toHaveLength(301); expect(val(await x.docs.freshen!('d1'))).toBe('same');
  } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
}, processTimeout);

it('a deal folder written another way still lists its unread folders', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  put(vdr, 'a/x.csv', csv('x'));
  put(vdr, 'a/b/y.csv', csv('y'));
  const undo = bar(() => [path.join(vdr, 'a', 'b')]);
  try {
    const written = vdr.replace(/\//g, '\\').toUpperCase() + '\\';
    const office = pc(root, { id: 'office', foldersNow: () => [written] });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    expect(unreadPaths(office)).toEqual([path.join(vdr, 'a', 'b')]);
  } finally { undo(); }
}, processTimeout);

it('a folder inside a closed folder stays unread when a PC that cannot open the outer one reads later', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  put(vdr, 'a/x.csv', csv('x'));
  put(vdr, 'a/b/y.csv', csv('y'));
  put(vdr, 'c.csv', csv('c'));
  // on the first PC "a/b" may not be opened; on the laptop, "a" itself
  let closed = 'b'; const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
  const no = (p: unknown) => !!closed && typeof p === 'string' && p === path.join(vdr,
    ...(closed === 'b' ? ['a', 'b'] : ['a']));
  const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
  (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err();
    return (realAsync as any)(p, ...a); };
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    expect(unreadPaths(office)).toEqual([path.join(vdr, 'a', 'b')]);
    closed = 'a';
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    expect(unreadPaths(laptop)).toEqual([path.join(vdr, 'a', 'b')]);
    expect(unreadPaths(office)).toEqual([path.join(vdr, 'a', 'b')]);
    // no PC has read it yet
    closed = '';
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    // it opens on the laptop: read
    expect(laptop.docs.unread!('d1')).toEqual([]); expect(office.docs.unread!('d1')).toEqual([]);
  } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
}, processTimeout);

it(
  'a PC that can open a folder another PC could not takes it in at its next look and speaks for it; until ' +
  'then it counts as unread',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
  fs.mkdirSync(path.join(vdr, '07 Placeholder'));
  // an empty folder: nothing in it is ever recorded
  let barred = false; const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
  const no = (p: unknown) => barred && p === path.join(vdr, '07 Placeholder');
  const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
  (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err();
    return (realAsync as any)(p, ...a); };
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    barred = true;
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    barred = false;
    expect(unreadPaths(office)).toEqual([path.join(vdr, '07 Placeholder')]);
    // the office read before the laptop said: it has not said it took it in
    expect(val(await office.docs.freshen!('d1'))).toBe('running');
    await office.docs.settled('d1');
    // its next look does
    expect(office.docs.unread!('d1')).toEqual([]); expect(laptop.docs.unread!('d1')).toEqual([]);
    expect(val(await office.docs.freshen!('d1'))).toBe('same'
      );                       // and does not read it again for that
  } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
}, processTimeout);

it(
  'two PCs each barred from a different folder: each speaks for the other\'s, so neither counts as unread, ' +
  'and a look writes nothing',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
  fs.mkdirSync(path.join(vdr, '30 Clean team'));
  fs.mkdirSync(path.join(vdr, '31 Board only'));
  put(vdr, '32 Both barred/x.csv', csv('x'));
  let who = 'office'; const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
  const no = (p: unknown) => p === path.join(vdr, '32 Both barred') || p === path.join(vdr,
    who === 'office' ? '30 Clean team' : '31 Board only');
  const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
  (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err();
    return (realAsync as any)(p, ...a); };
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    who = 'laptop';
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    const lines = () => fs.readdirSync(path.join(root, 'shared')).filter((n) => n.startsWith('docs-')).reduce(
      (a, n) => a + fs.readFileSync(path.join(root, 'shared', n), 'utf8').split('\n').length, 0);
    // the laptop read after the office said, so took the office's in; the office takes the laptop's in at its next
    // look, once
    who = 'office'; expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');
    const before = lines();
    for (let round = 0; round < 4; round++) for (const [name, x] of [['office', office], ['laptop', laptop]] as const) {
      who = name; expect(val(await x.docs.freshen!('d1'))).toBe('same');
      expect(unreadPaths(x)).toEqual([path.join(vdr, '32 Both barred')]); // only the folder neither could open
    }
    expect(lines()).toBe(before);
  } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
}, processTimeout);

it('same-named closed folders in two deal folders are told apart', async () => {
  const root = tmp(); const seller = path.join(root, 'Seller VDR'), buyer = path.join(root, 'Buyer VDR');
  for (const v of [seller, buyer]) { put(v, 'a.csv', csv(v)); fs.mkdirSync(path.join(v, '03 Legal')); }
  const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
  const no = (p: unknown) => typeof p === 'string' && p.endsWith(`${path.sep}03 Legal`);
  const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
  (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err();
    return (realAsync as any)(p, ...a); };
  try {
    const x = pc(root, { folders: () => [seller, buyer] });
    val(await x.docs.index('d1', [folder(seller), folder(buyer)]));
    await x.docs.settled('d1');
    expect(unreadPaths(x)).toEqual([path.join(buyer, '03 Legal'), path.join(seller, '03 Legal')]);
    expect(x.docs.unread!('d1').map(({ noticePath }) => noticePath))
      .toEqual(['Buyer VDR/03 Legal', 'Seller VDR/03 Legal']);
  } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
}, processTimeout);

it('a PC whose reading is older than a folder, or whose copy does not hold it, does not speak for it', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
  let barred = false;
  let hidden = false;
  const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
  const clean = path.join(vdr, '09 Clean team');
  const no = (p: unknown) => barred && p === clean;
  const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
  // the office's copy may not hold the folder at all: it is not listed there
  const hide = (p: unknown, r: any) => (hidden && p === vdr && Array.isArray(r) ? r.filter(
    (e: any) => (typeof e === 'string' ? e : e.name) !== '09 Clean team') : r);
  (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err();
    return hide(p, (realSync as any)(p, ...a)); };
  (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err();
    return hide(p, await (realAsync as any)(p, ...a)); };
  const realStat = fs.statSync;
  (fs as any).statSync = (p: any, ...a: any[]
    ) => { if (hidden && typeof p === 'string' && p.startsWith(clean)) throw Object.assign(new Error('ENOENT'),
    { code: 'ENOENT' });
    return (realStat as any)(p, ...a); };
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    for (let i = 0; i < 5; i++) put(vdr, `09 Clean team/Doc ${i}.csv`, csv(`clean ${i}`));
    // added after the office read
    barred = true;
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    barred = false;
    expect(unreadPaths(laptop)).toEqual([path.join(vdr, '09 Clean team')]);
    expect(unreadPaths(office)).toEqual([path.join(vdr, '09 Clean team')]);
    hidden = true;
    await office.docs.freshen!('d1');
    await office.docs.settled('d1');
    // the office's copy without it: still unread, as the laptop's own copy has it
    hidden = false;
    expect(unreadPaths(laptop)).toEqual([path.join(vdr, '09 Clean team')]);
    expect(val(await office.docs.freshen!('d1'))).toBe('running');
    await office.docs.settled('d1');
    // it arrives there: read
    expect(laptop.docs.unread!('d1')).toEqual([]);
    expect(names(office.docs).filter((n) => n.startsWith('09 '))).toHaveLength(5);
  } finally { (fs as any).readdirSync = realSync;
  (fs.promises as any).readdir = realAsync;
  (fs as any).statSync = realStat; }
}, processTimeout);
it(
  'a PC that took a folder in and then may no longer open it says so at its next look, so what arrives there ' +
  'counts as unread',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
  const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
  let who = 'office'; let officeToo = false; const undo = bar(() => (who === 'laptop' || officeToo ? [clean] : []));
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    who = 'laptop';
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    who = 'office'; val(await office.docs.freshen!('d1')); await office.docs.settled('d1');
    expect(laptop.docs.unread!('d1')).toEqual([]);                                  // the office took it in (empty)
    officeToo = true; for (let i = 0; i < 5; i++) put(vdr, `30 Clean team/Doc ${i}.csv`, csv(`c${i}`));
    expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');
    expect(unreadPaths(laptop)).toEqual([path.join(vdr, '30 Clean team')]);
    expect(unreadPaths(office)).toEqual([path.join(vdr, '30 Clean team')]);
    expect(val(await office.docs.freshen!('d1'))).toBe('same');                     // said once
  } finally { undo(); }
}, processTimeout);

it('a closed folder that is renamed is named by its new name only', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
  const a = path.join(vdr, '30 Clean team'), b = path.join(vdr, '30 Clean team (restricted)'); fs.mkdirSync(a);
  const undo = bar(() => [a, b]);
  try {
    const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
    expect(unreadPaths(x)).toEqual([path.join(vdr, '30 Clean team')]);
    fs.renameSync(a, b);
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
    expect(unreadPaths(x)).toEqual([path.join(vdr, '30 Clean team (restricted)')]);
    expect(val(await x.docs.freshen!('d1'))).toBe('same');
  } finally { undo(); }
}, processTimeout);

it(
  'a PC that speaks for a folder another may not open keeps speaking for it however long nothing ' +
  'changes',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
  const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
  let who = 'office'; const undo = bar(() => (who === 'laptop' ? [clean] : []));
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    who = 'laptop';
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    who = 'office'; val(await office.docs.freshen!('d1')); await office.docs.settled('d1');
    expect(laptop.docs.unread!('d1')).toEqual([]);
    // both PCs in use, and nothing changes
    for (let day = 1; day <= 31; day++) {
      setSkew(day * 86_400_000);
      for (const [name, x] of [['office', office], ['laptop', laptop]] as const) { who = name;
      expect(val(await x.docs.freshen!('d1'))).toBe('same'); }
    }
    who = 'office'; expect(laptop.docs.unread!('d1')).toEqual([]); expect(office.docs.unread!('d1')).toEqual([]);
  } finally { undo(); setSkew(0); }
}, processTimeout);
for (const how of ['renamed', 'removed'] as const) it(
  `a closed folder that is no longer in the data room is not listed, whatever a PC not used again once saw: ${how}`, async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 2000; i++) put(vdr, `${String(i % 20).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
  const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
  let who = 'office'; const undo = bar(() => (who === 'laptop' ? [clean] : []));
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    who = 'laptop';
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    who = 'office'; await office.docs.freshen!('d1'); await office.docs.settled('d1');
    expect(office.docs.unread!('d1')).toEqual([]);
    // the laptop is no longer used; the data room renames or removes the folder
    if (how === 'renamed') fs.renameSync(clean, path.join(vdr, '30 Clean team (old)')); else fs.rmSync(clean,
      { recursive: true });
    // the laptop's old reading still names the folder, but the folder is not in the data room now: not listed
    for (const day of [0, 1, 2, 31, 32, 60]) {
      setSkew(day * 86_400_000);
      val(await office.docs.freshen!('d1'));
      await office.docs.settled('d1');
      expect(unreadPaths(office)).toEqual([]);
    }
  } finally { undo(); setSkew(0); }
}, processTimeout);

it(
  'a PC whose copy no longer holds an empty folder another PC may not open stops speaking for it at its next ' +
  'look',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 2000; i++) put(vdr, `${String(i % 20).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
  const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
  let who = 'office'; const undo = bar(() => (who === 'laptop' ? [clean] : []));
  const realStat = fs.statSync;   // the laptop's own copy still has the folder
  fs.statSync = ((p, ...a) => Reflect.apply(realStat, fs,
    [who === 'laptop' && p === clean ? vdr : p, ...a])) as typeof realStat;
  try {
    const office = pc(root, { id: 'office' });
    val(await office.docs.index('d1', [folder(vdr)]));
    await office.docs.settled('d1');
    who = 'laptop';
    const laptop = pc(root, { id: 'laptop' });
    val(await laptop.docs.index('d1', [folder(vdr)]));
    await laptop.docs.settled('d1');
    who = 'office'; await office.docs.freshen!('d1'); await office.docs.settled('d1');
    expect(laptop.docs.unread!('d1')).toEqual([]);
    fs.rmdirSync(clean);
    // only the office's copy loses it; the laptop's own copy still has it
    expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');
    who = 'laptop';
    expect(unreadPaths(laptop)).toEqual([path.join(vdr, '30 Clean team')]);
    // the laptop, still in use, still may not open it
    who = 'office';
    expect(val(await office.docs.freshen!('d1'))).toBe('same');
  } finally { undo(); fs.statSync = realStat; }
}, processTimeout);
it('a PC in use that may not open a folder keeps counting it as closed however long nothing changes',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 2000; i++) put(vdr, `${String(i % 20).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
  const clean = path.join(vdr, '30 Clean team');
  for (let i = 0; i < 50; i++) put(vdr, `30 Clean team/C${i}.csv`, csv(`c${i}`));
  const undo = bar(() => [clean]);
  try {
    const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
    for (const day of [1, 10, 29, 30, 31, 40, 60]) {
      setSkew(day * 86_400_000);
      expect(val(await x.docs.freshen!('d1'))).toBe('same');
      expect(unreadPaths(x)).toEqual([clean]);
    }
  } finally { undo(); setSkew(0); }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
