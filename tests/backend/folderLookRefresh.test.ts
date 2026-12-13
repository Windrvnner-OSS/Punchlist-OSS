// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { walk } from '../../src/backend/documents';
import { processTimeout } from '../deadlines';
import { tmp, put, csv, pc, folder, val, names, opened, setSkew } from './folderLookKit';

it('continues checking folders when the write for an unchanged folder is refused (#33)', async () => {
  const root = tmp();
  const stable = path.join(root, 'vdr');
  const changing = path.join(root, 'copy');
  put(stable, 'Reserve schedule.csv', csv('Monthly reserve schedule'));
  put(changing, 'Forecast.csv', csv('Original liquidity forecast'));
  const office = pc(root, { folders: () => [stable, changing] });
  val(await office.docs.index('d1', [folder(stable), folder(changing)]));
  await office.docs.settled('d1');
  const stableReads = () => (office.shared.read('docs-A-d1.jsonl') ?? '').trimEnd().split('\n')
    .filter((line) => JSON.parse(line).read === stable).length;
  const append = office.shared.append;
  try {
    setSkew(86_400_001);
    put(changing, 'Receivables.csv', csv('Receivables aging'));
    office.shared.append = (name, line) => {
      if (JSON.parse(line).read === stable) {
        throw Object.assign(new Error('Temporarily locked'), { code: 'EBUSY' });
      }
      append(name, line);
    };
    expect(val(await office.docs.freshen!('d1'))).toBe('running');
    await office.docs.settled('d1');
    expect(names(office.docs)).toContain('Receivables.csv');
    expect(stableReads()).toBe(1);

    office.shared.append = append;
    expect(val(await office.docs.freshen!('d1'))).toBe('same');
    expect(stableReads()).toBe(2);
    expect(val(await office.docs.freshen!('d1'))).toBe('same');
    expect(stableReads()).toBe(2);
  } finally {
    office.shared.append = append;
    setSkew(0);
  }
}, processTimeout);

it(
  'at deal scale: an unchanged data room of 3,000 files opens nothing; one added, one changed and one ' +
  'removed are all picked up, and only those are read',
  async () => {
  const root = tmp(); const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 3000; i++) put(vdr, `${String(i % 30).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
  const x = pc(root);
  expect(val(await x.docs.freshen!('d1'))).toBe('unknown');
  // never indexed here: a person starts that
  val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
  expect(names(x.docs)).toHaveLength(3000); expect(x.indexed).toEqual(['d1']);

  const lines = () => x.shared.read('docs-A-d1.jsonl')?.length ?? 0; const before = lines();
  let spy = opened(vdr); const t0 = Date.now();
  try { expect(val(await x.docs.freshen!('d1'))).toBe('same'); } finally { spy.restore(); }
  const ms = Date.now() - t0;
  expect(spy.n.count).toBe(0); expect(lines()).toBe(before); expect(x.indexed).toEqual(['d1']);
  expect(ms).toBeLessThan(5000);
  // a listing of names, sizes and dates only

  put(vdr, '05 Section/Model audit report.csv', csv('audit'));                     // added
  put(vdr, '07 Section/Doc 7.csv', csv('seven, revised'));                         // a new version saved over it
  fs.rmSync(path.join(vdr, '09 Section/Doc 9.csv'));                               // removed
  spy = opened(vdr);
  try { expect(val(await x.docs.freshen!('d1'))).toBe('running');
  await x.docs.settled('d1'); } finally { spy.restore(); }
  expect(spy.n.count).toBeLessThanOrEqual(4);
  // the two new files (each read once, maybe fingerprinted once), not the 3,000
  const now = names(x.docs);
  expect(now).toContain('05 Section/Model audit report.csv');
  expect(now).not.toContain('09 Section/Doc 9.csv');
  expect(now).toHaveLength(3000);
  expect((x.docs.records('d1') as any[]).filter((r) => r.rel === '07 Section/Doc 7.csv')).toHaveLength(1);
  // the old version left the place
  expect(x.indexed).toEqual(['d1', 'd1']);
  // the run's end starts the first pass, which looks at what arrived
  expect(val(await x.docs.poll('d1'))).toMatchObject({ done: true, folders: [{ files: 3000, indexed: 3000 }] });
  expect(val(await x.docs.freshen!('d1'))).toBe('same');                          // and the next look finds nothing new
}, processTimeout);

it(
  'a data room that cannot be reached, or only in part, starts nothing and takes nothing away; once it is ' +
  'back, what changed meanwhile is read',
  async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 200; i++) put(vdr, `${i % 4}/f${i}.csv`, csv(i));
  const x = pc(root); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
  const lines = () => x.shared.read('docs-A-d1.jsonl') ?? ''; const before = lines();
  // the drive drops: the folder is not there
  fs.renameSync(vdr, `${vdr}-away`);
  expect(val(await x.docs.freshen!('d1'))).toBe('same');
  expect(lines()).toBe(before);
  expect(names(x.docs)).toHaveLength(200);
  fs.renameSync(`${vdr}-away`, vdr);
  // a subfolder cannot be listed: the listing is not the whole folder, so nothing starts
  put(vdr, '2/new.csv', csv('new'));
  const real = fs.promises.readdir;
  const fault = vi.spyOn(fs.promises, 'readdir').mockImplementation(async (directory, options) => {
    if (String(directory) === path.join(vdr, '1')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return real(directory, options);
  });
  try {
    expect(await x.docs.freshen!('d1')).toMatchObject({
      ok: false, error: { message: expect.stringContaining('EIO') },
    });
  } finally {
    fault.mockRestore();
  }
  expect(lines()).toBe(before); expect(x.indexed).toEqual(['d1']);
  // an empty folder (a drive that answers with nothing) is not taken as emptied
  const away = `${vdr}-full`; fs.renameSync(vdr, away); fs.mkdirSync(vdr);
  expect(val(await x.docs.freshen!('d1'))).toBe('same'); expect(lines()).toBe(before);
  fs.rmdirSync(vdr); fs.renameSync(away, vdr);
  // back whole: the file added meanwhile is read, and nothing else changes
  expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
  expect(names(x.docs)).toHaveLength(201); expect(names(x.docs)).toContain('2/new.csv');
}, processTimeout);

it(
  'a run that broke part-way is finished by the next look; a folder taken off the deal is not read again; ' +
  'looks asked for at once are one look',
  async () => {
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
  (fs as any).createReadStream = (f: any, ...a: any[]
    ) => { if (typeof f === 'string' && f.startsWith(vdr
    ) && ++n === 1) { const { PassThrough } = require('node:stream');
    const s = new PassThrough();
    setTimeout(() => s.destroy(Object.assign(new Error('EIO'), { code: 'EIO' })), 5);
    return s; }
    return (real as any)(f, ...a); };
  try { expect(val(await x.docs.freshen!('d1'))).toBe('running');
  await x.docs.settled('d1'); } finally { (fs as any).createReadStream = real; }
  expect(val(await x.docs.poll('d1')).stopped).toBe(true); expect(names(x.docs)).not.toContain('a-late.csv');
  expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
  expect(names(x.docs)).toContain('a-late.csv'); expect(val(await x.docs.poll('d1')).done).toBe(true);
}, processTimeout);

it(
  'a run that finds nothing new and nothing gone (only dates changed) starts no first pass; one that finds a ' +
  'file gone does',
  async () => {
  const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 100; i++) put(vdr, `f${i}.csv`, csv(i));
  const x = pc(root);
  val(await x.docs.index('d1', [folder(vdr)]));
  await x.docs.settled('d1');
  expect(x.indexed).toEqual(['d1']);
  const later = new Date(Date.UTC(2026, 10, 18));
  for (let i = 0; i < 20; i++) fs.utimesSync(path.join(vdr, `f${i}.csv`), later, later);
  // a sync client wrote them again, same bytes
  expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
  expect(x.indexed).toEqual(['d1']);
  expect(val(await x.docs.poll('d1')).done).toBe(true);
  expect(val(await x.docs.freshen!('d1'))).toBe('same');
  fs.rmSync(path.join(vdr, 'f50.csv'));
  expect(val(await x.docs.freshen!('d1'))).toBe('running'); await x.docs.settled('d1');
  expect(x.indexed).toEqual(['d1', 'd1']); expect(names(x.docs)).toHaveLength(99);
}, processTimeout);

it('a file still being copied is deferred while a settled sibling is indexed', async () => {
  const root = tmp(); const vdr = path.join(root, 'vdr'); for (let i = 0; i < 20; i++) put(vdr, `f${i}.csv`, csv(i));
  const x = pc(root, { settleMs: 300 }); val(await x.docs.index('d1', [folder(vdr)])); await x.docs.settled('d1');
  const big = put(vdr, 'big.csv', csv('part one'));
  const growing = setTimeout(() => fs.appendFileSync(big, 'more,rows\n'.repeat(50)), 100);
  // the copy goes on while the look waits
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
  expect(val(await x.docs.freshen!('d1'))).toBe('running');
  await x.docs.settled('d1');
  // finished copying: read whole
  const rec = (x.docs.records('d1') as any[]).find((r) => r.rel === 'big.csv');
  expect(rec.size).toBe(fs.statSync(big).size);
}, processTimeout);
it('the listing is in a fixed order and holds every file but the housekeeping ones', async () => {
  const root = tmp(); const vdr = path.join(root, 'vdr');
  for (const rel of ['b/2.csv', 'b/10.csv', 'a.csv', 'B/x.csv', 'c/d/e.csv', '.hidden', '~$lock.docx',
    'Thumbs.db', 'z/empty.csv']) put(vdr, rel, rel.endsWith('empty.csv') ? '' : csv(rel));
  expect((await walk(vdr)).map((f) => f.rel)).toEqual(
    ['.hidden', 'B/x.csv', 'a.csv', 'b/10.csv', 'b/2.csv', 'c/d/e.csv', 'z/empty.csv']);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
