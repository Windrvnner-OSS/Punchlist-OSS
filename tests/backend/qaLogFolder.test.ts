import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  archiveOf, saveLog, createLog, sha256, restoreAside, whoHasOpen, keptEdits, settleKept,
} from '../../src/backend/qaLogFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { datedWorkbookNames, asideFixtureName } from './qaLogWorkingFiles';
import { trackPaths } from './openedPaths';
import { noted } from '../../src/ports/errorNotes';
import {
  folder, bytes, at, list, FILE, withLog, read, asides, archiveHashes, later, refuseLiveClaim, save,
} from './qaLogFolderFixture';

describe('the archive folder', () => {
  it('creates 01. Archive when it is missing', () => {
    const dir = folder();
    expect(archiveOf(dir)).toBe(path.join(dir, '01. Archive'));
    expect(list(dir)).toEqual(['01. Archive']);
  });

  it('reuses an existing 01. Archive', () => {
    const dir = folder('01. Archive', 'Old', '02. Archive');
    fs.writeFileSync(path.join(dir, '01. Archive', 'existing.csv'), 'original');
    expect(archiveOf(dir)).toBe(path.join(dir, '01. Archive'));
    expect(list(path.join(dir, '01. Archive'))).toEqual(['existing.csv']);
  });

  it('reuses 01. Archive when another writer creates it just before mkdir', () => {
    const dir = folder();
    const archive = path.join(dir, '01. Archive');
    const mkdir = fs.mkdirSync;
    const race = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce((name, options) => {
      mkdir(archive);
      return mkdir(name, options);
    });
    try {
      expect(archiveOf(dir)).toBe(archive);
      expect(list(dir)).toEqual(['01. Archive']);
    } finally {
      race.mockRestore();
    }
  });
});

describe('saving the log', () => {
  afterEach(() => vi.restoreAllMocks());
  it('puts the version it replaces in the archive, dated, then saves over the log in place', () => {
    const d = withLog('theirs', 'Archive');
    const r = save(d, 'theirs + ours');
    expect(r).toEqual({ status: 'written', archive: 'Lender A Q&A 2026-11-15 1612.xlsx' });
    expect(read(d)).toBe('theirs + ours');
    expect(read(path.join(d, 'Archive'), 'Lender A Q&A 2026-11-15 1612.xlsx')).toBe('theirs');
    expect(list(d)).toEqual(['Archive', FILE]);
  });
  it('never writes over an archive file: a second save in the same minute gets " (2)"', () => {
    const d = withLog('one'); save(d, 'two'); expect(save(d, 'three')).toMatchObject({ status: 'written', archive: 'Lender A Q&A 2026-11-15 1612 (2).xlsx' });
    const archive = path.join(d, '01. Archive');
    const replaced = ['Lender A Q&A 2026-11-15 1612.xlsx', 'Lender A Q&A 2026-11-15 1612 (2).xlsx'];
    expect(replaced.map((file) => read(archive, file))).toEqual(['one', 'two']);
  });
  it('writes nothing while the log is open in Excel or LibreOffice', () => {
    for (const lock of [`~$${FILE}`, `.~lock.${FILE}#`]) {
      const d = withLog();
      fs.writeFileSync(path.join(d, lock), '');
      expect(save(d, 'ours')).toEqual({ status: 'later', reason: 'busy' });
      expect(read(d)).toBe('theirs');
    }
  });
  // The owner-file fixtures follow LibreOffice's reverse-engineered layout (svl msodocumentlockfile), not a capture.
  const excelOwner = (name: string, size = 165) => {
    const bytes = Buffer.alloc(size, 0x20);
    bytes[0] = name.length;
    bytes.write(name, 1, 'latin1');
    bytes.writeUInt16LE(name.length, 55);
    bytes.write(name, 57, 'utf16le');
    for (let i = 57 + 2 * name.length; i < size; i += 2) {
      bytes[i] = 0x20;
      bytes[i + 1] = 0;
    }
    return bytes;
  };
  const wordOwner = (name: string, size = 162) => {
    const bytes = Buffer.alloc(size, 0);
    bytes[0] = name.length;
    bytes.write(name, 1, 'latin1');
    bytes.writeUInt16LE(name.length, 54);
    bytes.write(name, 56, 'utf16le');
    return bytes;
  };
  const nativeLock = (text: string) => {
    const d = withLog();
    fs.writeFileSync(path.join(d, `.~lock.${FILE}#`), text);
    return whoHasOpen(d, FILE);
  };
  const ownerFile = (bytes: Buffer) => {
    const d = withLog();
    fs.writeFileSync(path.join(d, `~$${FILE}`), bytes);
    return { d, by: whoHasOpen(d, FILE) };
  };
  it('names the Excel owner of the log, as the file Excel leaves beside it is laid out', () => {
    const { d, by } = ownerFile(excelOwner('adöe'));
    expect(by).toBe('adöe');
    expect(save(d, 'ours')).toEqual({ status: 'later', reason: 'busy', by: 'adöe' });
  });
  it('names the Word style owner at its own offsets, including a 32 and a 52 unit name', () => {
    expect(ownerFile(wordOwner('adöe')).by).toBe('adöe');
    expect(ownerFile(wordOwner('x'.repeat(32))).by).toBe('x'.repeat(32));
    expect(ownerFile(wordOwner('x'.repeat(52))).by).toBe('x'.repeat(52));
    expect(ownerFile(excelOwner('y'.repeat(52))).by).toBe('y'.repeat(52));
  });
  it('shows a name as it is, digits only or with spaces kept', () => {
    expect(ownerFile(excelOwner('1234')).by).toBe('1234');
    expect(ownerFile(excelOwner(' ab ')).by).toBe(' ab ');
    expect(ownerFile(excelOwner('   ')).by).toBe('');
  });
  it('reads the name from the UTF-16 copy when the ANSI length differs (a name Windows cannot spell in ANSI)', () => {
    const unequal = excelOwner('adöe');
    unequal[0] = 3;
    expect(ownerFile(unequal).by).toBe('adöe');
  });
  it('says in use with no name when the owner file cannot be read as one', () => {
    const zeroAnsi = excelOwner('adöe');
    zeroAnsi[0] = 0;
    expect(ownerFile(zeroAnsi).by).toBe('');
    expect(ownerFile(excelOwner('adöe').subarray(0, 60)).by).toBe('');
    const cut = wordOwner('x'.repeat(52), 160);
    expect(ownerFile(cut).by).toBe('');
    expect(ownerFile(Buffer.alloc(165, 0x41)).by).toBe('');
    expect(ownerFile(Buffer.alloc(0)).by).toBe('');
    const tooLong = excelOwner('x'.repeat(53));
    expect(ownerFile(tooLong).by).toBe('');
  });
  it('does not show a name that would turn the text around', () => {
    expect(ownerFile(excelOwner('jdoe\u202Egnp.exe')).by).toBe('');
    expect(ownerFile(excelOwner('jd\u0007oe')).by).toBe('');
    expect(ownerFile(excelOwner('jd\ud83doe')).by).toBe('');
  });
  it('says in use with no name when the owner file may not be read, and nothing when there is none', () => {
    const d = withLog();
    fs.mkdirSync(path.join(d, `~$${FILE}`));
    expect(whoHasOpen(d, FILE)).toBe('');
    expect(whoHasOpen(withLog(), FILE)).toBeNull();
  });
  it('names the LibreOffice owner: the display name, else the login, with escapes undone', () => {
    const tail = 'PC-12,16.11.2026 09:12,file:///X:/Deals/Log.xlsx;';
    expect(nativeLock(`sroe,broe,${tail}`)).toBe('sroe');
    expect(nativeLock(`,broe,${tail}`)).toBe('broe');
    expect(nativeLock(`Doe\\, Jay,broe,${tail}`)).toBe('Doe, Jay');
    expect(nativeLock(String.raw`A\;B\\C,broe,${tail}`)).toBe('A;B\\C');
    expect(nativeLock('')).toBe('');
  });
  it('writes nothing over a version someone saved since it was read: the next update starts from theirs', () => {
    const d = withLog(); const was = sha256(bytes('theirs')); fs.writeFileSync(path.join(d, FILE), 'theirs, edited a moment ago');
    expect(save(d, 'ours', was)).toEqual({ status: 'later', reason: 'conflict' });
    expect(read(d)).toBe('theirs, edited a moment ago');
  });
  // Found by the a save by someone else at the moment the app saves
  it('puts back a log a cut-off save left under its aside name, then saves', () => {
    const d = folder();
    const aside = path.join(d, asideFixtureName(FILE));
    fs.writeFileSync(aside, 'theirs');
    const old = new Date(Date.now() - 5 * 60_000); fs.utimesSync(aside, old, old);
    expect(fs.statSync(aside).ctimeMs > Date.now() - 60_000).toBe(true);    // ctime is the move, which utimes cannot age: this is what a fresh one looks like
    // Moved aside in the last minute: another PC may be saving it.
    expect(restoreAside(d, FILE)).toBe(false);
    expect(list(d)).toEqual([path.basename(aside)]);
    later();
    expect(saveLog({ folder: d, file: FILE, bytes: bytes('ours'), was: sha256(bytes('theirs')), at }).status).toBe('written');
    expect(read(d)).toBe('ours');
    expect(fs.readFileSync(aside, 'utf8')).toBe('theirs');
  });
  it('says "in use" when the log is not there because another PC has it moved aside this moment', () => {
    const d = folder();
    const aside = asideFixtureName(FILE);
    fs.writeFileSync(path.join(d, aside), 'theirs');
    const saved = saveLog({ folder: d, file: FILE, bytes: bytes('ours'), was: sha256(bytes('theirs')), at });
    expect(saved).toEqual({ status: 'later', reason: 'conflict' });
    expect(list(d)).toEqual([aside]);
  });
  it('says "in use", not a raw error, when another PC removes its aside file while this one looks at it', () => {
    const d = folder();
    fs.writeFileSync(path.join(d, asideFixtureName(FILE)), 'theirs');
    const stat = fs.statSync; vi.spyOn(fs, 'statSync').mockImplementation(((f: string, o?: never) => { if (String(f).endsWith('.old')) throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' }); return stat(f, o); }) as never);
    const saved = saveLog({ folder: d, file: FILE, bytes: bytes('ours'), was: sha256(bytes('theirs')), at });
    expect(saved).toEqual({ status: 'later', reason: 'conflict' });
  });
  it('on a share with no links, still saves', () => {
    const d = withLog(); vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' }); });
    expect(saveLog({ folder: d, file: FILE, bytes: bytes('ours'), was: sha256(bytes('theirs')), at }).status).toBe('written'); vi.restoreAllMocks();
    expect(read(d)).toBe('ours');
    expect(list(d)).toEqual(['01. Archive', FILE]);
    expect(archiveHashes(d)).toEqual([sha256(bytes('theirs'))]);
  });
  it('never takes away an aside file while the log is not in place: it is the log', async () => {
    const d = folder();
    const aside = path.join(d, asideFixtureName(FILE));
    fs.writeFileSync(aside, 'theirs');
    later();
    refuseLiveClaim(path.join(d, FILE));
    const result = await nodeQaLogs({}).stamp({ folder: d, file: FILE });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed', message: expect.stringContaining('Busy') } });
    expect(fs.readFileSync(aside, 'utf8')).toBe('theirs');
  });
  it('never takes away an aside file of another log of the same name: another extension, or a long name cut short alike', () => {
    const d = folder();
    fs.writeFileSync(path.join(d, 'X Q&A log.xlsx'), 'xlsx v1');
    fs.mkdirSync(path.join(d, '01. Archive'));
    fs.writeFileSync(path.join(d, '01. Archive', 'X Q&A log 2026-11-15 1600.csv'), 'csv: the only copy here');
    const csvAside = asideFixtureName('X Q&A log.csv');
    fs.writeFileSync(path.join(d, csvAside), 'csv: the only copy here');
    const pre = 'P'.repeat(200);
    const fileA = `${pre} Lender A.xlsx`;
    const asideB = asideFixtureName(`${pre} Lender B.xlsx`);
    fs.writeFileSync(path.join(d, fileA), 'A v1');
    fs.writeFileSync(path.join(d, asideB), 'B: the only copy here');
    fs.writeFileSync(path.join(d, '01. Archive', 'B.xlsx'), 'B: the only copy here');
    later();
    expect(saveLog({ folder: d, file: 'X Q&A log.xlsx', bytes: bytes('xlsx v2'), was: sha256(bytes('xlsx v1')), at }).status).toBe('written');
    const result = saveLog({ folder: d, file: fileA, bytes: bytes('A v2'), was: sha256(bytes('A v1')), at });
    expect(result.status).toBe('written');
    expect(read(d, asideB)).toBe('B: the only copy here');
    expect(read(d, csvAside)).toBe('csv: the only copy here');
    expect(asides(d).sort()).toEqual(['B: the only copy here', 'csv: the only copy here']);
    const archive = path.join(d, '01. Archive');
    const archived = datedWorkbookNames(archive).map((name) => read(archive, name));
    expect(archived).toEqual(expect.arrayContaining(['A v1', 'xlsx v1']));
  });
  it('never takes away an aside file holding an edit the archive lacks (saved in the moment before the move)', () => {
    const d = withLog('theirs');
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      fs.writeFileSync(from, "theirs + sroe's edit");
      real(from, to);
    });
    refuseLiveClaim(path.join(d, FILE));
    expect(() => save(d, 'ours')).toThrow(); vi.restoreAllMocks();
    fs.writeFileSync(path.join(d, FILE), 'theirs');                                       // someone puts the archived version back under the log's name
    later();
    expect(save(d, 'ours')).toMatchObject({ status: 'written' });
    expect(asides(d)).toEqual(["theirs + sroe's edit"]);
    expect(archiveHashes(d)).toContain(sha256(bytes('theirs')));
  });
  // this PC's clock minutes ahead of the folder's, as Windows sign-in allows
  it('tells a file\'s age by the folder\'s clock: another PC\'s log moved aside a moment ago is neither put back nor taken away', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 60_000);
    const d = folder();
    const aside = asideFixtureName(FILE);
    fs.writeFileSync(path.join(d, aside), 'theirs');
    expect(restoreAside(d, FILE)).toBe(false);
    expect(list(d)).toEqual([aside]);
    // another PC archives the log and moves it aside while this one lists the folder to tidy up
    const e = withLog('v0', '01. Archive');
    const theirs = path.join(e, aside);
    const rd = fs.readdirSync;
    let done = false;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, o?: never) => {
      if (!done && !o && String(p) === e) {
        done = true;
        fs.writeFileSync(path.join(e, '01. Archive', 'Lender A Q&A 2026-11-17 1000.xlsx'), 'v0');
        fs.renameSync(path.join(e, FILE), theirs);
      }
      return rd(p, o);
    }) as typeof fs.readdirSync);
    try { saveLog({ folder: e, file: FILE, bytes: bytes('ours'), was: sha256(bytes('v0')), at }); }
    catch (error) { noted(error, 'a failure this test lets happen'); /* the log went from under it: not saved */ }
    expect(fs.readFileSync(theirs, 'utf8')).toBe('v0');
  });
  it('writes nothing when Windows refuses the file (open in Excel), and leaves no temporary file', () => {
    const d = withLog(); vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); });
    expect(save(d, 'ours')).toEqual({ status: 'later', reason: 'conflict' });
    expect(read(d)).toBe('theirs');
    expect(list(d).filter((f) => f.startsWith('~'))).toEqual([]);
  });
  it('a file called "01. Archive" does not stop the save: the archive is "01. Archive (2)"', () => {
    const d = withLog();
    fs.writeFileSync(path.join(d, '01. Archive'), 'x');
    expect(save(d, 'ours').status).toBe('written');
    expect(read(d, '01. Archive')).toBe('x');
    expect(datedWorkbookNames(path.join(d, '01. Archive (2)'))).toHaveLength(1);
  });
  it('a long log name is archived under a name cut short to fit', () => {
    const d = folder(); const long = `${'L'.repeat(240)}.xlsx`; fs.writeFileSync(path.join(d, long), 'theirs');
    expect(saveLog({ folder: d, file: long, bytes: bytes('ours'), was: sha256(bytes('theirs')), at }).status).toBe('written');
    for (const f of list(path.join(d, '01. Archive'))) expect(Buffer.byteLength(f)).toBeLessThanOrEqual(255);
  });
});

describe('a new log', () => {
  it('takes the name asked for, or the first free one: it never replaces a file', () => {
    const d = withLog(); expect(createLog(d, 'Project Proseware Q&A log.xlsx', bytes('new'))).toBe('Project Proseware Q&A log.xlsx');
    expect(createLog(d, FILE, bytes('new'))).toBe('Lender A Q&A (2).xlsx'); expect(read(d)).toBe('theirs');
  });
});

describe('retained log archives', () => {
  it('recognizes an edit to a CSV whose first header starts with PK', () => {
    const dir = folder();
    const file = 'Questions.csv';
    const content = 'PK,Question\n1,Hello\n';
    const name = asideFixtureName(file).replace(/\.old$/, '.kept');
    try {
      fs.writeFileSync(path.join(dir, file), content);
      fs.writeFileSync(path.join(dir, name), content);
      expect(keptEdits(dir, file).map((edit) => edit.name)).toEqual([name]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists the archive once when settling 200 retained copies', () => {
    const dir = withLog('theirs', 'Archive');
    const archive = path.join(dir, 'Archive');
    const kept = Array.from({ length: 100 }, (_, index) => {
      const name = asideFixtureName(FILE, { attempt: index.toString(16).padStart(8, '0') });
      const content = bytes(`version ${index}`);
      const names = [name, name.replace(/\.old$/, '.kept')];
      for (const copy of names) fs.writeFileSync(path.join(dir, copy), content);
      return names.map((copy) => ({ name: copy, hash: sha256(content) }));
    }).flat();
    const listings = vi.spyOn(fs, 'readdirSync');
    try {
      expect(settleKept(dir, FILE, kept)).toHaveLength(200);
      expect(listings.mock.calls.filter(([target]) => target === archive)).toHaveLength(1);
      expect(list(archive)).toHaveLength(100);
    } finally {
      listings.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['a dated archive', 'A', 56],
    ['a saved-meanwhile archive', 'AB', 35],
  ])('keeps complete Unicode characters in %s', (kind, prefix, count) => {
    const dir = folder('Archive');
    const file = `${prefix}${'😀'.repeat(60)}.xlsx`;
    const content = bytes('the retained version');
    const hash = sha256(content);
    try {
      fs.writeFileSync(path.join(dir, file), content);
      if (kind === 'a dated archive') {
        expect(saveLog({ folder: dir, file, bytes: bytes('new'), was: hash, at }).status).toBe('written');
      } else {
        const name = asideFixtureName(file);
        fs.writeFileSync(path.join(dir, name), content);
        expect(settleKept(dir, file, [{ name, hash }])).toEqual([name]);
      }
      const [name] = datedWorkbookNames(path.join(dir, 'Archive'));
      expect(name.startsWith(`${prefix}${'😀'.repeat(count)} `)).toBe(true);
      expect(name).not.toContain('�');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('leaves a retained edit that changes while its archive copy is written', () => {
  const dir = withLog('theirs', 'Archive');
  const name = asideFixtureName(FILE);
  const source = path.join(dir, name);
  const content = bytes('retained');
  fs.writeFileSync(source, content);
  const write = fs.writeFileSync;
  const where = trackPaths();
  const writes = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
    write(target, data, options);
    if (where(target).includes(' saved meanwhile')) write(source, 'edited after the archive was written');
  });
  try {
    expect(settleKept(dir, FILE, [{ name, hash: sha256(content) }])).toEqual([]);
    expect(read(dir, name)).toBe('edited after the archive was written');
  } finally {
    writes.mockRestore();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
