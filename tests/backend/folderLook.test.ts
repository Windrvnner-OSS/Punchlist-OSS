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
  }, processTimeout);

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
  }, processTimeout);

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
  }, processTimeout);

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

  it('the listing is in a fixed order and holds every file but the housekeeping ones', async () => {
    const root = tmp(); const vdr = path.join(root, 'vdr');
    for (const rel of ['b/2.csv', 'b/10.csv', 'a.csv', 'B/x.csv', 'c/d/e.csv', '.hidden', '~$lock.docx', 'Thumbs.db', 'z/empty.csv']) put(vdr, rel, rel.endsWith('empty.csv') ? '' : csv(rel));
    expect((await walk(vdr)).map((f) => f.rel)).toEqual(['.hidden', 'B/x.csv', 'a.csv', 'b/10.csv', 'b/2.csv', 'c/d/e.csv', 'z/empty.csv']);
  });

});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
