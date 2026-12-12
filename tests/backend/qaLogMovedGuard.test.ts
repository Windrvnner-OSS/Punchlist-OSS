import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { at, folder, stagedLogs } from './qaLogInterruptedSaveFixture';

type ReadFault = {
  name: string;
  suffix: string;
  occurrence: number;
  linkless?: boolean;
  liveClaim?: boolean;
  refused?: boolean;
  displaced?: boolean;
  peer?: 'after move' | 'during restore';
};

const cases: ReadFault[] = [
  { name: 'hashing the moved workbook', suffix: '.old', occurrence: 1 },
  { name: 'verifying the dated archive hash', suffix: '.xlsx', occurrence: 1 },
  { name: 'checking the moved workbook after verifying the archive', suffix: '.old', occurrence: 2 },
  { name: 'checking the staged hash', suffix: '.tmp', occurrence: 1 },
  { name: 'reading the staged bytes for linkless publication', suffix: '.tmp', occurrence: 2, linkless: true },
  { name: 'checking the live claim', suffix: 'Q&A.xlsx', occurrence: 1, liveClaim: true, linkless: true },
  { name: 'hashing the aside after publication is refused', suffix: '.old', occurrence: 3, refused: true },
  { name: 'verifying the aside during restoration', suffix: '.old', occurrence: 4, refused: true },
  { name: 'reading the aside for the exclusive restore', suffix: '.old', occurrence: 5, refused: true },
  { name: 'hashing the aside when a displaced workbook is put back', suffix: '.old', occurrence: 3, displaced: true },
  { name: 'reading displaced bytes for filing', suffix: '.old', occurrence: 4, displaced: true, peer: 'after move' },
  { name: 'verifying the displaced archive copy', suffix: '.xlsx', occurrence: 2, displaced: true, peer: 'after move' },
  { name: 'checking the aside after a peer saves', suffix: '.old', occurrence: 2, peer: 'after move' },
  { name: 'checking the aside before a peer races the restore', suffix: '.old', occurrence: 2, peer: 'during restore' },
];

const file = 'Q&A.xlsx';
const error = Object.assign(new Error('Workbook read interrupted'), { code: 'EIO' });

function interruptMovedRead(live: string, asideBytes: Buffer, fault: ReadFault): () => string {
  let aside = '';
  let reads = 0;
  let refused = false;
  const rename = fs.renameSync;
  const read = fs.readFileSync;
  const stat = fs.lstatSync;
  const open = fs.openSync;
  const link = fs.linkSync;
  function interrupt(target: fs.PathOrFileDescriptor) {
    if (aside && String(target).endsWith(fault.suffix) && ++reads === fault.occurrence) throw error;
  }
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === live && !aside) fs.writeFileSync(live, asideBytes);
    rename(from, to);
    if (from !== live || aside) return;
    aside = String(to);
    if (fault.peer === 'after move') fs.writeFileSync(live, 'peer workbook');
  });
  vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
    if (!fault.liveClaim) interrupt(args[0]);
    return read(...args);
  }) as typeof read);
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof stat>) => {
    if (fault.liveClaim) interrupt(args[0]);
    return stat(...args);
  }) as typeof stat);
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to === live && (fault.linkless || fault.refused)) {
      throw Object.assign(new Error('No links'), { code: 'ENOTSUP' });
    }
    link(from, to);
  });
  vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
    if (fault.refused && !refused && target === live && flags === 'wx') {
      refused = true;
      throw Object.assign(new Error('Live name busy'), { code: 'EBUSY' });
    }
    if (fault.peer === 'during restore' && target === live && flags === 'wx') {
      fs.closeSync(open(live, 'wx'));
      fs.writeFileSync(live, 'peer workbook');
    }
    return open(target, flags, mode);
  });
  return () => aside;
}

it.each(cases)('settles the live name and reports both copies after EIO while $name', (fault) => {
  const dir = folder();
  const live = path.join(dir, file);
  const original = Buffer.from('original workbook');
  const proposed = Buffer.from('proposed update');
  const asideBytes = fault.displaced ? Buffer.from('edit just before the move') : original;
  fs.writeFileSync(live, original);
  try {
    const movedPath = interruptMovedRead(live, asideBytes, fault);
    const result = invokeSave(() => saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at }));
    const aside = movedPath();
    expect(fs.readFileSync(live, 'utf8')).toBe(fault.peer ? 'peer workbook' : asideBytes.toString());
    expect(result).toBeInstanceOf(Error);
    expect(hasCause(result, error)).toBe(true);
    expect(String(result)).toContain(aside);
    expect(fs.readFileSync(aside)).toEqual(asideBytes);
    expect(stagedLogs(dir)).toEqual([proposed]);
    const stage = fs.readdirSync(dir).find((name) => name.startsWith('~punchlist-retained-stage-'))!;
    expect(String(result)).toContain(path.join(dir, stage, fs.readdirSync(path.join(dir, stage))[0]));
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function invokeSave(save: () => unknown): unknown {
  try {
    return save();
  } catch (error) {
    return error;
  }
}

function hasCause(error: unknown, cause: Error): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof AggregateError && error.errors.some((part) => part === cause || hasCause(part, cause))) {
    return true;
  }
  return error.cause === cause || hasCause(error.cause, cause);
}
