// Looking at an indexed deal's folders again compares its listing with the last run at deal scale.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { walk } from '../../src/backend/documents';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { bar } from './barFolders';
import {
  freezeFolderClock, setSkew, tmp, put, csv, pc, folder, val, names, putQuarterlyReports,
} from './folderLookKit';

describe('looking at an indexed deal’s folders again', () => {
  it('a replacement supersedes older sightings and an unchanged copy restores its sighting (#33)', async () => {
    const root = tmp();
    const room = path.join(root, 'vdr');
    const copy = path.join(root, 'copy');
    const dayMs = 86_400_000;
    const clockDifference = 20 * 60_000;
    const rel = 'Finance/Facility 1/Liquidity Forecast - Q1 2022.csv';
    putQuarterlyReports(room);
    fs.cpSync(room, copy, { recursive: true });
    const office = pc(root, { id: 'office' });
    const laptop = pc(root, { id: 'laptop' });
    const versions = (computer: ReturnType<typeof pc>) =>
      computer.docs.records('d1').filter((record) => record.rel === rel).map((record) => record.docId);
    const officeLines = () => (office.shared.read('docs-office-d1.jsonl') ?? '').trimEnd().split('\n').length;
    // Use exact 24-hour intervals to exercise the folder-read heartbeat boundary.
    freezeFolderClock(true);
    try {
      val(await office.docs.index('d1', [folder(room)]));
      await office.docs.settled('d1');
      expect(office.docs.records('d1')).toHaveLength(2000);
      const [original] = versions(office);
      setSkew(clockDifference);
      val(await laptop.docs.mapFolder('d1', room, copy, true));
      val(await laptop.docs.index('d1', [folder(room)]));
      await laptop.docs.settled('d1');
      const indexed = officeLines();
      for (let day = 1; day <= 31; day++) {
        setSkew(day * dayMs);
        expect(await office.docs.freshen!('d1')).toEqual({ ok: true, value: 'same' });
      }
      expect(val(await office.docs.freshen!('d1'))).toBe('same');
      const afterLooks = officeLines();

      setSkew(31 * dayMs + clockDifference);
      put(copy, rel, 'Report,Period,Amount\nRevised liquidity forecast,Q1 2022,125000\n');
      expect(val(await laptop.docs.freshen!('d1'))).toBe('running');
      await laptop.docs.settled('d1');
      expect(versions(office)).not.toContain(original);
      expect(versions(laptop)).toEqual(versions(office));
      expect(versions(office)).toHaveLength(1);
      expect(afterLooks).toBe(indexed + 31);
      setSkew(31 * dayMs);
      expect(val(await office.docs.freshen!('d1'))).toBe('running');
      await office.docs.settled('d1');
      expect(versions(office)).toContain(original);
      expect(versions(office)).toHaveLength(2);
      const resighted = officeLines();
      expect(val(await office.docs.freshen!('d1'))).toBe('same');
      expect(officeLines()).toBe(resighted);

      // The laptop replaces a different revision and therefore does not retract the original again.
      setSkew(62 * dayMs + clockDifference);
      put(copy, rel, 'Report,Period,Amount\nFinal liquidity forecast with reserve,Q1 2022,140000\n');
      expect(val(await laptop.docs.freshen!('d1'))).toBe('running');
      await laptop.docs.settled('d1');
      expect(versions(laptop)).toHaveLength(2);
      expect(versions(laptop)).toContain(original);

      // Restarting the office PC leaves both standing sightings alone.
      setSkew(62 * dayMs);
      const reopened = pc(root, { id: 'office' });
      expect(val(await reopened.docs.freshen!('d1'))).toBe('same');
      expect(versions(reopened)).toEqual(versions(laptop));
    } finally {
      setSkew(0);
      freezeFolderClock(false);
    }
  }, processTimeout);

  it('keeps a failed folder registry read when looking for a moved source', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    const source = put(vdr, 'source.csv', csv('source'));
    put(vdr, 'another.csv', csv('another'));
    let fail = false;
    const x = pc(root, { folders: () => {
      if (fail) throw new Error('The deal folder registry is locked');
      return [vdr];
    } });
    val(await x.docs.index('d1', [folder(vdr)]));
    await x.docs.settled('d1');
    const record = x.docs.records('d1').find(({ name }) => name === 'source.csv')!;
    fs.renameSync(source, path.join(vdr, 'moved.csv'));
    fail = true;
    const result = await x.docs.readSheet('d1', { docId: record.docId, doc: record.name }, {});
    expect(result).toMatchObject({
      ok: false, error: { message: expect.stringContaining('The deal folder registry is locked') },
    });
  });

  it('does not report an unchanged room when checking the root failed', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    put(vdr, 'source.csv', csv('source'));
    const x = pc(root);
    val(await x.docs.index('d1', [folder(vdr)]));
    await x.docs.settled('d1');
    const stat = fs.statSync;
    const fault = vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      if (file === vdr) throw Object.assign(new Error('The room root did not answer'), { code: 'EIO' });
      return stat(file, options);
    });
    try {
      expect(await x.docs.freshen!('d1')).toMatchObject({
        ok: false, error: { message: expect.stringContaining('The room root did not answer') },
      });
      expect(fault.mock.calls.filter(([file]) => file === vdr).length).toBeGreaterThan(1);
    } finally {
      fault.mockRestore();
    }
  });

  it('does not accept a folder placement when its presence probe fails', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    put(vdr, 'source.csv', csv('source'));
    const x = pc(root);
    val(await x.docs.index('d1', [folder(vdr)]));
    await x.docs.settled('d1');
    const openDir = fs.opendirSync;
    const probe = vi.spyOn(fs, 'opendirSync').mockImplementation((file, options) => {
      if (file === vdr) throw new Error('The room presence probe failed');
      return openDir(file, options);
    });
    try {
      expect(await x.docs.findFolders!(['d1'])).toMatchObject({
        ok: false, error: { message: expect.stringContaining('The room presence probe failed') },
      });
      expect(probe.mock.calls.filter(([file]) => file === vdr).length).toBeGreaterThan(1);
    } finally {
      probe.mockRestore();
    }
  });

  it('a run that broke part-way is finished by the next look; a folder taken off the deal is not read again; looks asked for at once are one look', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'), other = path.join(root, 'other');
    for (let i = 0; i < 50; i++) { put(vdr, `a${i}.csv`, csv(i)); put(other, `b${i}.csv`, csv(`b${i}`)); }
    let on = [vdr, other]; const x = pc(root, { folders: () => on });
    val(await x.docs.index('d1', [folder(vdr), folder(other)])); await x.docs.settled('d1');
    // taken off the deal: a file added there is not read
    on = [vdr]; put(other, 'b-new.csv', csv('b-new'));
    expect(val(await x.docs.freshen!('d1'))).toBe('same'); expect(names(x.docs)).not.toContain('b-new.csv');
    // three looks at once make one run
    put(vdr, 'a-new.csv', csv('a-new'));
    const r = await Promise.all([x.docs.freshen!('d1'), x.docs.freshen!('d1'), x.docs.freshen!('d1')]);
    expect(r.map((y) => val(y))).toEqual(['running', 'running', 'running']); await x.docs.settled('d1');
    expect(x.indexed).toHaveLength(2); expect(names(x.docs)).toContain('a-new.csv');
    // a run that the data room broke part-way: the next look reads the folder again even though nothing changed since
    put(vdr, 'a-late.csv', csv('late')); let n = 0; const real = fs.createReadStream;
    (fs as any).createReadStream = (f: any, ...a: any[]) => { if (typeof f === 'string' && f.startsWith(vdr) && ++n === 1) { const { PassThrough } = require('node:stream'); const s = new PassThrough(); setTimeout(() => s.destroy(Object.assign(new Error('EIO'), { code: 'EIO' })), 5); return s; } return (real as any)(f, ...a); };
    try { expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1'); } finally { (fs as any).createReadStream = real; }
    expect(val(await x.docs.poll('d1')).stopped).toBe(true); expect(names(x.docs)).not.toContain('a-late.csv');
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
    expect(names(x.docs)).toContain('a-late.csv'); expect(val(await x.docs.poll('d1')).done).toBe(true);
  }, 60000);

  it('a run that finds nothing new and nothing gone (only dates changed) starts no first pass; one that finds a file gone does', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 100; i++) put(vdr, `f${i}.csv`, csv(i));
    const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1'); expect(x.indexed).toEqual(['d1']);
    const later = new Date(Date.UTC(2026, 10, 18)); for (let i = 0; i < 20; i++) fs.utimesSync(path.join(vdr, `f${i}.csv`), later, later);   // a sync client wrote them again, same bytes
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
    expect(x.indexed).toEqual(['d1']); expect(val(await x.docs.poll('d1')).done).toBe(true); expect(val(await x.docs.freshen!('d1'))).toBe('same');
    fs.rmSync(path.join(vdr, 'f50.csv'));
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
    expect(x.indexed).toEqual(['d1', 'd1']); expect(names(x.docs)).toHaveLength(99);
  }, 60000);

  it('a file still being copied is deferred while a settled sibling is indexed', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `f${i}.csv`, csv(i));
    const x = pc(root, { settleMs: 300 }); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
    const big = put(vdr, 'big.csv', csv('part one'));
    const growing = setTimeout(() => fs.appendFileSync(big, 'more,rows\n'.repeat(50)), 100);                    // the copy goes on while the look waits
    put(vdr, 'ready.csv', csv('settled'));
    try {
      expect(val(await x.docs.freshen!('d1'))).toBe('running');
      await x.docs.settled('d1');
    } finally {
      clearTimeout(growing);
    }
    expect(names(x.docs)).toContain('ready.csv');
    expect(names(x.docs)).not.toContain('big.csv');
    expect(val(await x.docs.poll('d1')).log).toContain('big.csv: still changing, read at the next look');
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');                      // finished copying: read whole
    const rec = (x.docs.records('d1') as any[]).find((r) => r.rel === 'big.csv'); expect(rec.size).toBe(fs.statSync(big).size);
  }, 60000);

  it('a new file that is locked when the look reads it is read at a later look, though nothing else changed', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 10; i++) put(vdr, `f${i}.csv`, csv(i));
    const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
    const locked = put(vdr, 'locked.csv', csv('open in Excel')); const real = fs.createReadStream;
    (fs as any).createReadStream = (f: any, ...a: any[]) => { if (f === locked) { const { PassThrough } = require('node:stream'); const s = new PassThrough(); setTimeout(() => s.destroy(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })), 5); return s; } return (real as any)(f, ...a); };
    try { expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1'); } finally { (fs as any).createReadStream = real; }
    expect(names(x.docs)).not.toContain('locked.csv');
    expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');                      // closed again: read
    expect(names(x.docs)).toContain('locked.csv'); expect(val(await x.docs.freshen!('d1'))).toBe('same');
  }, 60000);

  it('a folder inside the data room that this person may not open: changes elsewhere are still read, and once it opens it is read', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 300; i++) put(vdr, `${String(i % 6).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
    // "03 Section" may not be listed, as for a person the data room's permissions keep out
    const realSync = fs.readdirSync, realAsync = fs.promises.readdir; let closed = true;
    const no = (p: unknown) => closed && typeof p === 'string' && p.endsWith(`${path.sep}03 Section`);
    const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
    (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
    (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realAsync as any)(p, ...a); };
    try {
      const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
      expect(names(x.docs)).toHaveLength(250);
      expect(val(await x.docs.freshen!('d1'))).toBe('same');                                                   // nothing changed: nothing read, the closed folder is not a change
      put(vdr, '05 Section/Model audit report.csv', csv('audit'));
      expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
      expect(names(x.docs)).toContain('05 Section/Model audit report.csv'); expect(names(x.docs)).toHaveLength(251);
      closed = false;                                                                                         // it opens: its files are read
      expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
      expect(names(x.docs)).toHaveLength(301); expect(val(await x.docs.freshen!('d1'))).toBe('same');
    } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
  }, 60000);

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
      expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, 'a', 'b')]);
    } finally { undo(); }
  }, 60000);

  it('a folder inside a closed folder stays unread when a PC that cannot open the outer one reads later', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); put(vdr, 'a/x.csv', csv('x')); put(vdr, 'a/b/y.csv', csv('y')); put(vdr, 'c.csv', csv('c'));
    // on the first PC "a/b" may not be opened; on the laptop, "a" itself
    let closed = 'b'; const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
    const no = (p: unknown) => !!closed && typeof p === 'string' && p === path.join(vdr, ...(closed === 'b' ? ['a', 'b'] : ['a']));
    const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
    (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
    (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realAsync as any)(p, ...a); };
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, 'a', 'b')]);
      closed = 'a'; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');
      expect(laptop.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, 'a', 'b')]);
      expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, 'a', 'b')]);
      closed = ''; val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');            // it opens on the laptop: read
      expect(laptop.docs.unread!('d1')).toEqual([]); expect(office.docs.unread!('d1')).toEqual([]);
    } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
  }, 60000);

  it('a PC that can open a folder another PC could not takes it in at its next look and speaks for it; until then it counts as unread', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
    fs.mkdirSync(path.join(vdr, '07 Placeholder'));                                  // an empty folder: nothing in it is ever recorded
    let barred = false; const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
    const no = (p: unknown) => barred && p === path.join(vdr, '07 Placeholder'); const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
    (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
    (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realAsync as any)(p, ...a); };
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      barred = true; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');
      barred = false;
      expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '07 Placeholder')]);
      expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');   // its next look does
      expect(office.docs.unread!('d1')).toEqual([]); expect(laptop.docs.unread!('d1')).toEqual([]);
      expect(val(await office.docs.freshen!('d1'))).toBe('same');                       // and does not read it again for that
    } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
  }, 60000);

  it('two PCs each barred from a different folder: each speaks for the other\'s, so neither counts as unread, and a look writes nothing', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
    fs.mkdirSync(path.join(vdr, '30 Clean team')); fs.mkdirSync(path.join(vdr, '31 Board only')); put(vdr, '32 Both barred/x.csv', csv('x'));
    let who = 'office'; const realSync = fs.readdirSync, realAsync = fs.promises.readdir;
    const no = (p: unknown) => p === path.join(vdr, '32 Both barred') || p === path.join(vdr, who === 'office' ? '30 Clean team' : '31 Board only');
    const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
    (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realSync as any)(p, ...a); };
    (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err(); return (realAsync as any)(p, ...a); };
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      who = 'laptop'; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');
      const lines = () => fs.readdirSync(path.join(root, 'shared')).filter((n) => n.startsWith('docs-')).reduce((a, n) => a + fs.readFileSync(path.join(root, 'shared', n), 'utf8').split('\n').length, 0);
      // the laptop read after the office said, so took the office's in; the office takes the laptop's in at its next look, once
      who = 'office'; expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');
      const before = lines();
      for (let round = 0; round < 4; round++) for (const [name, x] of [['office', office], ['laptop', laptop]] as const) {
        who = name; expect(val(await x.docs.freshen!('d1'))).toBe('same');
        expect(x.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '32 Both barred')]);
      }
      expect(lines()).toBe(before);
    } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; }
  }, 60000);

  it('a PC whose reading is older than a folder, or whose copy does not hold it, does not speak for it', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
    let barred = false; let hidden = false; const realSync = fs.readdirSync, realAsync = fs.promises.readdir; const clean = path.join(vdr, '09 Clean team');
    const no = (p: unknown) => barred && p === clean; const err = () => Object.assign(new Error('EACCES'), { code: 'EACCES' });
    // the office's copy may not hold the folder at all: it is not listed there
    const hide = (p: unknown, r: any) => (hidden && p === vdr && Array.isArray(r) ? r.filter((e: any) => (typeof e === 'string' ? e : e.name) !== '09 Clean team') : r);
    (fs as any).readdirSync = (p: any, ...a: any[]) => { if (no(p)) throw err(); return hide(p, (realSync as any)(p, ...a)); };
    (fs.promises as any).readdir = async (p: any, ...a: any[]) => { if (no(p)) throw err(); return hide(p, await (realAsync as any)(p, ...a)); };
    const realStat = fs.statSync; (fs as any).statSync = (p: any, ...a: any[]) => { if (hidden && typeof p === 'string' && p.startsWith(clean)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return (realStat as any)(p, ...a); };
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      for (let i = 0; i < 5; i++) put(vdr, `09 Clean team/Doc ${i}.csv`, csv(`clean ${i}`));        // added after the office read
      barred = true; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1'); barred = false;
      expect(laptop.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '09 Clean team')]);
      expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '09 Clean team')]);
      hidden = true; await office.docs.freshen!('d1'); await office.docs.settled('d1');          // the office's copy without it: still unread
      hidden = false;                                                                             // the laptop's own copy has it
      expect(laptop.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '09 Clean team')]);
      expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');   // it arrives there: read
      expect(laptop.docs.unread!('d1')).toEqual([]); expect(names(office.docs).filter((n) => n.startsWith('09 '))).toHaveLength(5);
    } finally { (fs as any).readdirSync = realSync; (fs.promises as any).readdir = realAsync; (fs as any).statSync = realStat; }
  }, 60000);
  it('a PC that took a folder in and then may no longer open it says so at its next look, so what arrives there counts as unread', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
    const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
    let who = 'office'; let officeToo = false; const undo = bar(() => (who === 'laptop' || officeToo ? [clean] : []));
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      who = 'laptop'; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');
      who = 'office'; val(await office.docs.freshen!('d1')); await office.docs.settled('d1');
      expect(laptop.docs.unread!('d1')).toEqual([]);                                  // the office took it in (empty)
      officeToo = true; for (let i = 0; i < 5; i++) put(vdr, `30 Clean team/Doc ${i}.csv`, csv(`c${i}`));
      expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');
      expect(laptop.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '30 Clean team')]);
      expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '30 Clean team')]);
      expect(val(await office.docs.freshen!('d1'))).toBe('same');                     // said once
    } finally { undo(); }
  }, 60000);

  it('a folder no PC can open is unread even when a document read from it earlier is still known', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    for (let index = 0; index < 20; index++) put(vdr, `0${index % 4} Section/Doc ${index}.csv`, csv(index));
    const clean = path.join(vdr, '30 Clean team');
    put(vdr, '30 Clean team/Doc 0.csv', csv('c0'));
    let closed = false;
    const undo = bar(() => (closed ? [clean] : []));
    try {
      const office = pc(root, { id: 'office' });
      val(await office.docs.index('d1', [folder(vdr)]));
      await office.docs.settled('d1');
      expect(office.docs.unread!('d1')).toEqual([]);
      closed = true;
      val(await office.docs.freshen!('d1'));
      await office.docs.settled('d1');
      expect(office.docs.records('d1').some((record) => record.rel.startsWith('30 Clean team/'))).toBe(true);
      expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([clean]);
    } finally {
      undo();
    }
  }, 60000);

  it('a closed folder that is renamed is named by its new name only', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
    const a = path.join(vdr, '30 Clean team'), b = path.join(vdr, '30 Clean team (restricted)'); fs.mkdirSync(a);
    const undo = bar(() => [a, b]);
    try {
      const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
      expect(x.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '30 Clean team')]);
      fs.renameSync(a, b);
      expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
      expect(x.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '30 Clean team (restricted)')]);
      expect(val(await x.docs.freshen!('d1'))).toBe('same');
    } finally { undo(); }
  }, 60000);

  it('a PC that speaks for a folder another may not open keeps speaking for it however long nothing changes', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `0${i % 4} Section/Doc ${i}.csv`, csv(i));
    const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
    let who = 'office'; const undo = bar(() => (who === 'laptop' ? [clean] : []));
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      who = 'laptop'; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');
      who = 'office'; val(await office.docs.freshen!('d1')); await office.docs.settled('d1');
      expect(laptop.docs.unread!('d1')).toEqual([]);
      for (let day = 1; day <= 31; day++) {                                          // both PCs in use, and nothing changes
        setSkew(day * 86_400_000);
        for (const [name, x] of [['office', office], ['laptop', laptop]] as const) { who = name; expect(val(await x.docs.freshen!('d1'))).toBe('same'); }
      }
      who = 'office'; expect(laptop.docs.unread!('d1')).toEqual([]); expect(office.docs.unread!('d1')).toEqual([]);
    } finally { undo(); setSkew(0); }
  }, processTimeout);
  for (const how of ['renamed', 'removed'] as const) it(`a closed folder that is no longer in the data room is not listed, whatever a PC not used again once saw: ${how}`, async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 2000; i++) put(vdr, `${String(i % 20).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
    const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
    let who = 'office'; const undo = bar(() => (who === 'laptop' ? [clean] : []));
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      who = 'laptop'; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');
      who = 'office'; await office.docs.freshen!('d1'); await office.docs.settled('d1');
      expect(office.docs.unread!('d1')).toEqual([]);
      // the laptop is no longer used; the data room renames or removes the folder
      if (how === 'renamed') fs.renameSync(clean, path.join(vdr, '30 Clean team (old)')); else fs.rmSync(clean, { recursive: true });
      // the laptop's old reading still names the folder, but the folder is not in the data room now: not listed
      for (const day of [0, 1, 2, 31, 32, 60]) {
        setSkew(day * 86_400_000);
        val(await office.docs.freshen!('d1'));
        await office.docs.settled('d1');
        expect(office.docs.unread!('d1').map((entry) => entry.path)).toEqual([]);
      }
    } finally { undo(); setSkew(0); }
  }, processTimeout);

  it('a PC whose copy no longer holds an empty folder another PC may not open stops speaking for it at its next look', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 2000; i++) put(vdr, `${String(i % 20).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
    const clean = path.join(vdr, '30 Clean team'); fs.mkdirSync(clean);
    let who = 'office'; const undo = bar(() => (who === 'laptop' ? [clean] : []));
    const realStat = fs.statSync;                                                     // the laptop's own copy still has the folder
    fs.statSync = ((p, ...a) => Reflect.apply(realStat, fs, [who === 'laptop' && p === clean ? vdr : p, ...a])) as typeof realStat;
    try {
      const office = pc(root, { id: 'office' }); val(await office.docs.index('d1', [folder(vdr)])); await office.docs.settled('d1');
      who = 'laptop'; const laptop = pc(root, { id: 'laptop' }); val(await laptop.docs.index('d1', [folder(vdr)])); await laptop.docs.settled('d1');
      who = 'office'; await office.docs.freshen!('d1'); await office.docs.settled('d1');
      expect(laptop.docs.unread!('d1')).toEqual([]);
      fs.rmdirSync(clean);                                                            // only the office's copy loses it; the laptop's own copy still has it
      expect(val(await office.docs.freshen!('d1'))).toBe('running'); await office.docs.settled('d1');
      who = 'laptop'; expect(laptop.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '30 Clean team')]);
      who = 'office'; expect(val(await office.docs.freshen!('d1'))).toBe('same');
    } finally { undo(); fs.statSync = realStat; }
  }, processTimeout);
  it('a PC in use that may not open a folder keeps counting it as closed however long nothing changes', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 2000; i++) put(vdr, `${String(i % 20).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
    const clean = path.join(vdr, '30 Clean team'); for (let i = 0; i < 50; i++) put(vdr, `30 Clean team/C${i}.csv`, csv(`c${i}`));
    const undo = bar(() => [clean]);
    try {
      const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
      for (const day of [1, 10, 29, 30, 31, 40, 60]) {
        setSkew(day * 86_400_000);
        expect(val(await x.docs.freshen!('d1'))).toBe('same');
        expect(x.docs.unread!('d1').map((entry) => entry.path)).toEqual([path.join(vdr, '30 Clean team')]);
      }
    } finally { undo(); setSkew(0); }
  }, processTimeout);
  it('the listing is in a fixed order and holds every file but the housekeeping ones', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr');
    for (const rel of ['b/2.csv', 'b/10.csv', 'a.csv', 'B/x.csv', 'c/d/e.csv', '.hidden', '~$lock.docx', 'Thumbs.db', 'z/empty.csv']) put(vdr, rel, rel.endsWith('empty.csv') ? '' : csv(rel));
    expect((await walk(vdr)).map((f) => f.rel)).toEqual(['.hidden', 'B/x.csv', 'a.csv', 'b/10.csv', 'b/2.csv', 'c/d/e.csv', 'z/empty.csv']);
  });

});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
