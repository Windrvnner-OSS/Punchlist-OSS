import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { trackPaths } from './openedPaths';
import { saveLog, keptEdits, restoreAside, sha256 } from '../../src/backend/qaLogFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { asideName, workingId } from '../../src/backend/qaLogPublication';
import { datedWorkbookNames } from './qaLogWorkingFiles';
import { noted } from '../../src/ports/errorNotes';
import {
  bytes, at, list, FILE, withLog, read, asides, visibleEntries, archiveNames, archiveHashes, later, save,
} from './qaLogFolderFixture';

describe('archiving around workbook publication', () => {
  afterEach(() => vi.restoreAllMocks());
  it('keeps the replaced workbook if a peer changes the archive during cleanup verification', () => {
    const folder = withLog('original workbook');
    const archive = path.join(folder, '01. Archive', 'Lender A Q&A 2026-11-15 1612.xlsx');
    const readFile = fs.readFileSync;
    let replaced = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor) => {
      const bytes = readFile(file);
      if (!replaced && file === archive) {
        replaced = true;
        fs.writeFileSync(archive, 'peer archive content');
      }
      return bytes;
    }) as typeof fs.readFileSync);

    expect(save(folder, 'published workbook').status).toBe('written');
    expect(replaced).toBe(true);
    expect(readFile(archive, 'utf8')).toBe('peer archive content');
    const aside = list(folder).filter((name) => name.endsWith('.old'));
    expect(aside.map((name) => readFile(path.join(folder, name), 'utf8'))).toEqual(['original workbook']);
  });
  it('keeps the dated base when someone saves just before the app does, without replacing their version', () => {
    const d = withLog();
    const was = sha256(bytes('theirs'));
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === path.join(d, FILE)) fs.writeFileSync(from, 'theirs, saved just now');
      real(from, to);
    });
    expect(save(d, 'ours', was)).toEqual({ status: 'later' });
    vi.restoreAllMocks();
    expect(read(d)).toBe('theirs, saved just now');
    expect(archiveHashes(d)).toEqual([sha256(bytes('theirs'))]);
    expect(visibleEntries(d)).toEqual(['01. Archive', FILE]);
    expect(asides(d)).toEqual(['theirs, saved just now']);
  });
  it('archives the checked bytes, not the peer version restored to the live name', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const listFiles = fs.readdirSync;
    let peerSaved = false;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, options?: { withFileTypes?: boolean }) => {
      if (!peerSaved && dir === folder && options?.withFileTypes) {
        peerSaved = true;
        fs.writeFileSync(live, 'Peer log');
      }
      return Reflect.apply(listFiles, fs, [dir, options]);
    }) as typeof fs.readdirSync);
    expect(save(folder, 'Updated log', sha256(bytes('theirs')))).toEqual({ status: 'later' });
    expect(sha256(fs.readFileSync(live))).toBe(sha256(bytes('Peer log')));
    expect(archiveHashes(folder)).toEqual([sha256(bytes('theirs'))]);
  });
  function refusePublication(
    live: string, refusal: (file: fs.PathLike, flags: fs.OpenMode) => void = () => undefined,
    linksUnavailable = () => false,
    publicationError = new Error('Publication refused'),
  ) {
    const link = fs.linkSync;
    const open = fs.openSync;
    let publishing = false;
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      publishing = String(from).endsWith('.tmp');
      if (linksUnavailable()) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      if (publishing) throw new Error('Link refused');
      link(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      refusal(file, flags);
      if (publishing && file === live && flags === 'wx') {
        publishing = false;
        throw publicationError;
      }
      return open(file, flags, mode);
    });
  }

  it('restores the missing workbook after a linkless share accepts receipt renames again', () => {
    const folder = withLog();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.pending')) {
        throw Object.assign(new Error('Receipt rename refused'), { code: 'EACCES' });
      }
      rename(from, to);
    });
    expect(() => save(folder, 'Updated log')).toThrow(AggregateError);
    expect(fs.existsSync(path.join(folder, FILE))).toBe(false);
    expect(asides(folder)).toEqual(['theirs']);
    expect(archiveHashes(folder)).toEqual([sha256(bytes('theirs'))]);
    vi.restoreAllMocks();
    later();
    expect(restoreAside(folder, FILE)).toBe(true);
    expect(read(folder)).toBe('theirs');
  });

  it('merges an edit through the original handle after a busy linkless publication', async () => {
    const folder = withLog();
    const file = 'Q&A.csv';
    const location = { folder, file };
    const live = path.join(folder, file);
    const baseline = 'No.,Question,Response\n1,Where is the permit?,\n2,Who signed?,\n';
    const peer = baseline.replace('permit?,', 'permit?,In section 2');
    const proposed = baseline.replace('signed?,', 'signed?,The director');
    fs.writeFileSync(live, baseline);
    const handle = fs.openSync(live, 'r+');
    try {
      const busy = Object.assign(new Error('Publication busy'), { code: 'EBUSY' });
      refusePublication(live, undefined, () => true, busy);
      expect(saveLog({ ...location, bytes: bytes(proposed), was: sha256(bytes(baseline)), at }))
        .toEqual({ status: 'later' });
      vi.restoreAllMocks();
      expect(read(folder, file)).toBe(baseline);
      fs.ftruncateSync(handle, 0);
      fs.writeFileSync(handle, peer);
    } finally {
      fs.closeSync(handle);
    }
    expect(read(folder, file)).toBe(baseline);
    const archive = path.join(folder, '01. Archive', 'Q&A 2026-11-15 1612.csv');
    expect(fs.readFileSync(archive, 'utf8')).toBe(baseline);
    later();
    const retained = keptEdits(folder, file);
    expect(retained).toHaveLength(1);
    expect(retained[0].hash).toBe(sha256(bytes(peer)));
    expect.soft(retained[0].base).toEqual({ file: archive, hash: sha256(bytes(baseline)) });

    const logs = nodeQaLogs({ now: () => at });
    const opts = { sheet: 'Sheet1', headerRow: 1 };
    const snapshot = await logs.read(location, { ...opts, kept: { n: 0, text: 1 } });
    if (!snapshot.ok || !snapshot.value.kept) throw new Error('The retained Q&A edit was not read');
    const { files, steps } = snapshot.value.kept;
    const saved = await logs.save({
      ...location, sheet: opts.sheet, stamp: snapshot.value.stamp,
      steps: [...steps, { kind: 'cell', row: 2, col: 2, value: 'The director' }],
    });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written' } });
    const settled = await logs.settle!({ ...location, kept: files });
    expect(settled.ok && settled.value.gone).toHaveLength(1);
    const merged = await logs.read(location, opts);
    expect(merged).toMatchObject({
      ok: true, value: { rows: [['1', 'Where is the permit?', 'In section 2'], ['2', 'Who signed?', 'The director']] },
    });
  });

  it('keeps the dated archive when a failed publication restores the checked log', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    refusePublication(live);
    expect(() => save(folder, 'Updated log')).toThrow('Publication refused');
    expect(sha256(fs.readFileSync(live))).toBe(sha256(bytes('theirs')));
    expect(archiveHashes(folder)).toEqual([sha256(bytes('theirs'))]);
    expect(list(folder).filter((name) => name.endsWith('.old')).map((name) => read(folder, name))).toEqual(['theirs']);
  });
  it('leaves no archive record after a thrown save if the live workbook or aside is missing', () => {
    for (const restoreFails of [false, true]) {
      const folder = withLog();
      const live = path.join(folder, FILE);
      let liveClaims = 0;
      refusePublication(live, (file, flags) => {
        if (file === live && flags === 'wx' && ++liveClaims === 2 && restoreFails) {
          throw new Error('Restore refused');
        }
        if (!restoreFails && String(file).endsWith('.settled') && fs.existsSync(live)) {
          // A peer retires the aside after the restore has copied its bytes to the live name.
          const aside = list(folder).find((name) => name.endsWith('.old'))!;
          fs.unlinkSync(path.join(folder, aside));
        }
      });

      expect(() => save(folder, 'Updated log')).toThrow('Publication refused');
      vi.restoreAllMocks();
      expect(list(folder).filter((name) => name.endsWith('.archive'))).toEqual([]);
      if (restoreFails) {
        expect(fs.existsSync(live)).toBe(false);
        expect(asides(folder)).toEqual(['theirs']);
      } else {
        expect(read(folder)).toBe('theirs');
        expect(asides(folder)).toEqual([]);
      }
    }
  });
  it('leaves an unchanged recovered copy dormant while the dated archive holds its bytes', () => {
    const folder = withLog();
    const file = 'Q&A.csv';
    const live = path.join(folder, file);
    const original = bytes('No.,Question,Answer\n1,Where is the permit?,In section 2\n');
    fs.writeFileSync(live, original);
    refusePublication(live);
    expect(() => saveLog({ folder, file, bytes: bytes('Updated log'), was: sha256(original), at }))
      .toThrow('Publication refused');
    vi.restoreAllMocks();
    later();
    expect(keptEdits(folder, file)).toEqual([]);
    const aside = list(folder).find((name) => name.endsWith('.old'))!;
    expect(sha256(fs.readFileSync(path.join(folder, aside)))).toBe(sha256(original));
    fs.writeFileSync(live, 'Peer log');
    expect(keptEdits(folder, file)).toEqual([]);
  });
  // an edit saved just before the move, a new file at the log's name meanwhile, and the archive refusing their copy
  describe('keeps the version moved aside whenever the archive does not hold it', () => {
    function raced(dir: string): void {
      const rename = fs.renameSync;
      let moves = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to);
        if (++moves !== 1) return;
        fs.writeFileSync(to, "theirs + sroe's edit");
        fs.writeFileSync(path.join(dir, FILE), 'someone made a new file');
      });
    }

    function refuse(code: string): void {
      const write = fs.writeFileSync;
      const where = trackPaths();
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (where(file).includes('saved meanwhile')) throw Object.assign(new Error(code), { code });
        write(file, data, options);
      });
    }

    it.each(['EACCES', 'EBUSY', 'EPERM'])('keeps the peer edit when the archive refuses it (%s)', (code) => {
      const d = withLog();
      raced(d);
      refuse(code);
      expect(save(d, 'ours')).toEqual({ status: 'later' });
      vi.restoreAllMocks();
      expect(read(d)).toBe('someone made a new file');
      expect(asides(d)).toEqual(['theirs + sroe\'s edit']);
      const archive = path.join(d, '01. Archive');
      expect(archiveNames(archive).map((name) => read(archive, name))).toEqual(['theirs']);
    });
    it('when the share fails as their copy is written (EIO): their edit stays in the folder', () => {
      const d = withLog();
      raced(d);
      refuse('EIO');
      expect(() => save(d, 'ours')).toThrow();
      vi.restoreAllMocks();
      expect(asides(d)).toEqual(['theirs + sroe\'s edit']);
    });
    it('keeps the moved version even after the archive receives a copy', () => {
      const d = withLog();
      raced(d);
      expect(save(d, 'ours')).toEqual({ status: 'later' });
      vi.restoreAllMocks();
      expect(visibleEntries(d)).toEqual(['01. Archive', FILE]);
      expect(asides(d)).toHaveLength(1);
      expect(archiveHashes(d)).toEqual(["theirs + sroe's edit", 'theirs'].map((text) => sha256(bytes(text))).sort());
    });
    it('does not remove a held aside left by an earlier save', () => {
      const folder = withLog();
      raced(folder);
      const remove = fs.rmSync;
      vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
        if (String(file).endsWith('.old')) throw Object.assign(new Error('Held working file'), { code: 'EBUSY' });
        remove(file, options);
      });
      expect(save(folder, 'Updated log')).toEqual({ status: 'later' });
      vi.restoreAllMocks();
      const held = asides(folder);
      expect(held).toHaveLength(1);

      later();
      expect(save(folder, 'Updated log').status).toBe('written');
      expect(asides(folder)).toEqual(held);
      const archive = path.join(folder, '01. Archive');
      expect(datedWorkbookNames(archive).map((file) => read(archive, file))).toContain('someone made a new file');
      const filed = list(archive).filter((file) => file.includes('saved meanwhile'));
      expect(filed.map((file) => read(archive, file))).toEqual(held);
    });
    it('keeps the dated base when a peer takes the live name', () => {
      const d = withLog();
      const live = path.join(d, FILE);
      const open = fs.openSync;
      vi.spyOn(fs, 'linkSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' });
      });
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === live && flags === 'wx') fs.writeFileSync(live, 'someone made a new file');
        return open(file, flags, mode);
      });
      expect(save(d, 'ours')).toEqual({ status: 'later' });
      vi.restoreAllMocks();
      expect(read(d)).toBe('someone made a new file');
      expect(visibleEntries(d)).toEqual(['01. Archive', FILE]);
      expect(asides(d)).toEqual(['theirs']);
      const archive = path.join(d, '01. Archive');
      expect(list(archive).map((file) => read(archive, file))).toEqual(['theirs']);
    });
  });
  // a save cut off after the log was moved aside, and another PC saving at the same moment
  it('creates no archive copy across five retries while Excel holds the unchanged log', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === live) throw Object.assign(new Error('Excel holds the log'), { code: 'EBUSY' });
      rename(from, to);
    });
    for (let attempt = 0; attempt < 5; attempt++) expect(save(folder, 'Updated log')).toEqual({ status: 'later' });
    expect(sha256(fs.readFileSync(live))).toBe(sha256(bytes('theirs')));
    expect(archiveHashes(folder)).toEqual([]);
    expect(list(folder)).toEqual([FILE]);
  });
  it('never opens an archive file when Excel refuses to move the unchanged log', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const open = fs.openSync;
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === live) throw Object.assign(new Error('Excel holds the log'), { code: 'EBUSY' });
      rename(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (String(file).includes('01. Archive') && flags === 'wx') throw new Error('Archive write refused');
      return open(file, flags, mode);
    });
    expect(save(folder, 'Updated log')).toEqual({ status: 'later' });
    expect(read(folder)).toBe('theirs');
    expect(archiveHashes(folder)).toEqual([]);
  });
  it.each([false, true])('keeps only the displaced bytes when a refused move sees a peer save (%s)', (peerSaved) => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      if (peerSaved) fs.writeFileSync(live, 'Peer log');
      throw Object.assign(new Error('Excel holds the log'), { code: 'EBUSY' });
    });
    expect(save(folder, 'Updated log')).toEqual({ status: 'later' });
    expect(read(folder)).toBe(peerSaved ? 'Peer log' : 'theirs');
    expect(archiveHashes(folder)).toEqual(peerSaved ? [sha256(bytes('theirs'))] : []);
  });
  it('writes no archive when Excel refuses to move the live workbook over a stale aside', () => {
    const folder = withLog();
    let aside = '';
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((_from, to) => {
      aside = String(to);
      fs.writeFileSync(aside, 'stale workbook');
      throw Object.assign(new Error('Excel holds the log'), { code: 'EBUSY' });
    });

    expect(save(folder, 'Updated log')).toEqual({ status: 'later' });
    expect(read(folder)).toBe('theirs');
    expect(archiveHashes(folder)).toEqual([]);
    expect(fs.readFileSync(aside, 'utf8')).toBe('stale workbook');
  });

  it('restores the live workbook when moving it aside succeeds but reports EBUSY', () => {
    const folder = withLog();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      fs.writeFileSync(from, 'peer edit');
      rename(from, to);
      throw Object.assign(new Error('Move acknowledgment lost'), { code: 'EBUSY' });
    });
    expect(save(folder, 'Updated log')).toEqual({ status: 'later' });
    expect(read(folder)).toBe('peer edit');
    expect(archiveHashes(folder)).toEqual([sha256(bytes('theirs'))]);
  });

  it('restores the live workbook after an aside read fails following archive verification', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const rename = fs.renameSync;
    const readFile = fs.readFileSync;
    let aside = '';
    let archiveRead = false;
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      rename(from, to);
      aside = String(to);
      throw Object.assign(new Error('Move acknowledgment lost'), { code: 'EBUSY' });
    });
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof readFile>) => {
      if (args[0] === aside && archiveRead && !fs.existsSync(live)) {
        archiveRead = false;
        throw Object.assign(new Error('Aside read interrupted'), { code: 'EIO' });
      }
      const content = readFile(...args);
      if (path.dirname(String(args[0])) === path.join(folder, '01. Archive')) archiveRead = true;
      return content;
    }) as typeof readFile);

    expect(() => save(folder, 'Updated log')).toThrow('Aside read interrupted');
    expect(read(folder)).toBe('theirs');
    expect(fs.readFileSync(aside, 'utf8')).toBe('theirs');
    expect(fs.readFileSync(aside.replace(/\.old$/, '.archive'), 'utf8')).toBe('Lender A Q&A 2026-11-15 1612.xlsx');
    expect(archiveHashes(folder)).toEqual([sha256(bytes('theirs'))]);
  });

  it('lists reviewed copies for filing only even with a verified archived base', () => {
    const folder = withLog('later edit', 'Archive');
    const file = 'Q&A.csv';
    fs.writeFileSync(path.join(folder, file), 'later edit');
    const archive = 'Q&A archived.csv';
    const hash = sha256(bytes('reviewed edit'));
    fs.writeFileSync(path.join(folder, 'Archive', archive), 'base');
    const stem = asideName(`${workingId(file)}.tmp`, archive, sha256(bytes('base'))).slice(0, -4);
    const names = [`${stem}.kept`, `${stem}.left`];
    for (const name of names) fs.writeFileSync(path.join(folder, name), 'reviewed edit');
    expect(keptEdits(folder, file).sort((a, b) => a.name.localeCompare(b.name)))
      .toEqual(names.map((name) => ({ name, hash, base: null })));
  });

  it('publishes after the receipt rename succeeds but reports EBUSY', () => {
    const folder = withLog();
    const rename = fs.renameSync;
    const link = fs.linkSync;
    const live = path.join(folder, FILE);
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(from, to);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (String(to).endsWith('.pending')) {
        throw Object.assign(new Error('Receipt acknowledgment lost'), { code: 'EBUSY' });
      }
    });
    expect(save(folder, 'Updated log').status).toBe('written');
    expect(read(folder)).toBe('Updated log');
  });

  it('never withdraws an archive after a peer replaces it during a refused publication', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const archive = path.join(folder, '01. Archive', 'Lender A Q&A 2026-11-15 1612.xlsx');
    refusePublication(live, (file, flags) => {
      if (file !== live || flags !== 'wx') return;
      fs.writeFileSync(archive, 'Peer archive');
    });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === archive) throw new Error('An archive must not be moved during a refused publication');
      rename(from, to);
    });
    expect(() => save(folder, 'Updated log')).toThrow('Publication refused');
    expect(read(path.dirname(archive), path.basename(archive))).toBe('Peer archive');
    expect(read(folder)).toBe('theirs');
    expect(asides(folder)).toEqual(['theirs']);
  });
  it('retains the checked bytes if a peer displaced them and the archive refuses the copy', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const rename = fs.renameSync;
    const open = fs.openSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === live) fs.writeFileSync(live, 'Peer log');
      rename(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (String(file).includes('01. Archive') && flags === 'wx') throw new Error('Archive write refused');
      return open(file, flags, mode);
    });
    expect(() => save(folder, 'Updated log')).toThrow('Archive write refused');
    expect(sha256(fs.readFileSync(live))).toBe(sha256(bytes('Peer log')));
    expect(archiveHashes(folder)).toEqual([]);
    const retained = list(folder).filter((name) => name.endsWith('.old'));
    expect(retained.map((name) => read(folder, name)).sort()).toEqual(['Peer log', 'theirs']);
  });
  it('retains the checked workbook when archive directory creation is refused during a peer save', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const mkdir = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      if (dir === path.join(folder, '01. Archive')) {
        fs.writeFileSync(live, 'Peer log');
        throw Object.assign(new Error('Archive directory refused'), { code: 'EACCES' });
      }
      return Reflect.apply(mkdir, fs, [dir, options]);
    }) as typeof fs.mkdirSync);
    expect(() => save(folder, 'Updated log')).toThrow('Archive directory refused');
    expect(sha256(fs.readFileSync(live))).toBe(sha256(bytes('Peer log')));
    const retained = list(folder).filter((name) => name.endsWith('.old'));
    expect(retained.map((name) => sha256(fs.readFileSync(path.join(folder, name))))).toEqual([sha256(bytes('theirs'))]);
  });
  it('a share that drops while the archive copy is written keeps the full original', () => {
    const d = withLog();
    const write = fs.writeFileSync;
    const where = trackPaths();
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (where(file).includes('Archive')) {
        write(file, (data as Uint8Array).slice(0, 2), options);
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      write(file, data, options);
    });
    expect(() => save(d, 'ours')).toThrow();
    vi.restoreAllMocks();
    expect(archiveHashes(d)).toEqual([]);
    expect(read(d)).toBe('theirs');
    expect(asides(d)).toEqual(['theirs']);
  });
  describe('an archive copy that fails never takes away another PC\'s file (#21)', () => {
    const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' });
    const theirs = 'other PC archived this, the only copy';
    const archived = (d: string) => {
      const archive = path.join(d, '01. Archive');
      return archiveNames(archive).map((file) => read(archive, file));
    };
    it('when the name is refused after another PC made it (EIO on the claim)', () => {
      const d = withLog();
      const real = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(p).includes('Archive') && flags === 'wx') { fs.writeFileSync(p, theirs); throw eio(); }
        return real(p, flags, mode);
      }) as typeof fs.openSync);
      expect(() => save(d, 'ours')).toThrow();
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([theirs]);
      expect(read(d)).toBe('theirs');
    });
    const swapped = (fails: boolean) =>
      `when another PC put its copy over the claimed name before the write ${fails ? 'failed' : 'ran'}`;
    for (const fails of [true, false]) it(swapped(fails), () => {
      const d = withLog();
      const real = fs.writeFileSync;
      const where = trackPaths();
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (!where(file).includes('Archive')) return real(file, data, options);
        fs.rmSync(where(file));
        real(where(file), theirs);
        if (fails) throw eio();
        real(file, data, options);
      });
      try { save(d, 'ours'); }
      catch (error) { noted(error, 'a failure this test lets happen'); /* the failing write */ } vi.restoreAllMocks();
      expect(archived(d)).toEqual([theirs]);
      expect(read(d)).toBe('theirs');   // the save failed: the log is as it was
    });
    it('isolates a short archive copy even when its handle also refuses to close', () => {
      const d = withLog();
      const write = fs.writeFileSync;
      const close = fs.closeSync;
      const where = trackPaths();
      let wroteShort = false;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (typeof file === 'number' && where(file).includes('Archive')) {
          fs.writeSync(file, (data as Uint8Array).slice(0, 2));
          wroteShort = true;
          throw eio();
        }
        write(file, data, options);
      });
      vi.spyOn(fs, 'ftruncateSync').mockImplementation(() => { throw eio(); });
      let refusedClose = false;
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        const archive = where(fd).includes('Archive');
        close(fd);
        if (archive) {
          refusedClose = true;
          throw eio();
        }
      });
      expect(() => save(d, 'ours')).toThrow('EIO');
      expect(wroteShort).toBe(true);
      expect(refusedClose).toBe(true);
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([]);
      expect(read(d)).toBe('theirs');
      expect(asides(d)).toEqual(['theirs']);
    });
    it('a copy whose handle fails to close does not authorize publication', () => {
      const d = withLog();
      const real = fs.closeSync;
      const where = trackPaths();
      vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
        const archive = path.basename(path.dirname(where(fd))) === '01. Archive';
        real(fd);
        if (archive) throw eio();
      }) as typeof fs.closeSync);
      expect(() => save(d, 'ours')).toThrow();
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([]);
      expect(read(d)).toBe('theirs');
    });
    it('on a share that gives no file numbers, a copy is still written and reported', () => {
      const d = withLog();
      const real = fs.fstatSync;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, o?: never) => {
        const st = real(fd, o) as unknown as fs.BigIntStats;
        const noFileNumber = Object.create(Object.getPrototypeOf(st));
        return typeof st.ino === 'bigint' ? Object.assign(noFileNumber, st, { ino: 0n }) : st;
      }) as typeof fs.fstatSync);
      expect(save(d, 'ours')).toMatchObject({ status: 'written' });
      vi.restoreAllMocks();
      expect(archived(d)).toEqual(['theirs']);
      expect(read(d)).toBe('ours');
    });
    it('a copy whose write fails after its name was claimed does not authorize publication', () => {
      const d = withLog();
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (typeof file === 'number') throw eio();
        write(file, data, options);
      });
      expect(() => save(d, 'ours')).toThrow();
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([]);
      expect(read(d)).toBe('theirs');
    });
  });
});
