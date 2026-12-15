import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MeaningShare, meaningShareKey } from '../../src/backend/meaningShare';
import { openMeaningFile, type MeaningFile } from '../../src/backend/meaningFile';
import { BLOCK_BYTES, readAll, writeFrame, writeDirectory } from '../../src/backend/meaningFrames';
import { meaningWindows } from '../../src/backend/meaningChunks';
import { meaningModelSpec, MEANING_PRECISION } from '../../src/backend/meaningModels';
import { installErrorNotes } from '../../src/ports/errorNotes';

const deal = 'deal-one';
const key = '0123456789abcdef';
const dimensions = 384;
const rowsPerBlock = Math.floor(BLOCK_BYTES / (dimensions * 4));
const target = 64 * 1024 * 1024;
const empty = Buffer.alloc(0);
let root: string;
let shared: string;
let work: string;
let source: MeaningFile;
let notes: string[];

const share = () => new MeaningShare(shared, 'small', key, dimensions);
const docId = (index: number) => index.toString(16).padStart(64, '0');
const record = (id: string) => ({ docId: id, file: source });

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'meaning-share-'));
  shared = path.join(root, 'shared');
  work = path.join(root, 'work');
  fs.mkdirSync(shared);
  fs.mkdirSync(work);
  source = await openMeaningFile(path.join(work, 'vectors.bin'), dimensions);
  notes = [];
  installErrorNotes(({ text }) => notes.push(text));
});

afterEach(() => {
  vi.restoreAllMocks();
  installErrorNotes(undefined);
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function add(id: string, blocks: number, rows = rowsPerBlock): void {
  const writer = source.begin(id);
  const vectors = new Float32Array(rows * dimensions);
  for (let block = 0; block < blocks; block++) {
    vectors.fill(0);
    for (let row = 0; row < rows; row++) vectors[row * dimensions + block % dimensions] = 1;
    writer.append(vectors);
  }
  writer.commit();
}

function checkRows(reader: MeaningShare, id: string, count: number, rows = rowsPerBlock, pass = 1): void {
  const [candidate] = reader.candidates(deal, id, pass);
  expect(candidate).toBeDefined();
  let seen = 0;
  expect(reader.adopt(deal, candidate, (vectors) => {
    expect(vectors.byteLength).toBeLessThanOrEqual(BLOCK_BYTES);
    for (let offset = 0; offset < vectors.length; offset += dimensions) {
      if (vectors[offset + Math.floor(seen / rows) % dimensions] !== 1) {
        throw new Error(`Wrong vector at row ${seen}`);
      }
      seen++;
    }
  }, pass)).toBe(true);
  expect(seen).toBe(count);
}

it('round trips 2,000 documents across several packs', () => {
  const ids = Array.from({ length: 2000 }, (_, index) => docId(index));
  const largeBlocks = Math.ceil(target / (2 * rowsPerBlock * dimensions * 4));
  for (const id of ids.slice(0, 3)) add(id, largeBlocks);
  for (const id of ids.slice(3)) add(id, 1, 1);
  share().publish(deal, ids.map(record), 1);
  expect(fs.readdirSync(shared).length).toBeGreaterThan(2);
  const reader = share();
  reader.refresh(deal, 1);
  for (const id of ids.slice(0, 3)) checkRows(reader, id, largeBlocks * rowsPerBlock);
  for (const id of ids.slice(3)) checkRows(reader, id, 1, 1);
});

const posix = it.skipIf(process.platform === 'win32');

posix('publishes a pack with the ordinary file mode so other accounts can read it', () => {
  const id = docId(1);
  add(id, 1);
  const before = process.umask(0o022);
  try {
    share().publish(deal, [record(id)], 1);
  } finally {
    process.umask(before);
  }
  const [name] = fs.readdirSync(shared);
  expect(fs.statSync(path.join(shared, name)).mode & 0o777).toBe(0o644);
});

it('streams five distinct vector blocks', () => {
  const id = docId(1);
  add(id, 5);
  share().publish(deal, [record(id)], 1);
  const reader = share();
  reader.refresh(deal, 1);
  checkRows(reader, id, 5 * rowsPerBlock);
});

function injectShortCopy() {
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw Object.assign(new Error('Links refused'), { code: 'EXDEV' });
  });
  vi.spyOn(fs, 'copyFileSync').mockImplementation((source, target) => {
    const head = Buffer.alloc(200);
    const fd = fs.openSync(source, 'r');
    fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    fs.writeFileSync(target, head, { flag: 'wx' });
    // The real copy removes its partial target when it fails.
    fs.unlinkSync(target);
    throw Object.assign(new Error('Injected short pack write'), { code: 'ENOSPC' });
  });
}

function watchPackIo() {
  const read = vi.spyOn(fs, 'readSync');
  const write = vi.spyOn(fs, 'writeSync');
  const whole = vi.spyOn(fs, 'readFileSync');
  const remove = vi.spyOn(fs, 'rmSync');
  return () => {
    expect(read.mock.calls.length).toBeGreaterThan(0);
    expect(read.mock.calls.every(([, buffer]) => buffer.byteLength <= BLOCK_BYTES)).toBe(true);
    const written = write.mock.calls.map((args) => (args as unknown[])[1]);
    expect(written.every((bytes) => ArrayBuffer.isView(bytes) && bytes.byteLength <= BLOCK_BYTES)).toBe(true);
    expect(whole.mock.calls.some(([file]) =>
      typeof file === 'number' || String(file).startsWith(root + path.sep))).toBe(false);
    expect(remove.mock.calls.every(([file]) => String(file).startsWith(work + path.sep))).toBe(true);
  };
}

it('streams an oversized record and removes local temporary packs after success and failure', () => {
  const id = docId(1);
  const blocks = Math.floor(target / (rowsPerBlock * dimensions * 4)) + 1;
  add(id, blocks);
  const localNames = fs.readdirSync(work);
  const publisher = share();
  injectShortCopy();
  const checkFailureIo = watchPackIo();
  publisher.publish(deal, [record(id)], 1);
  checkFailureIo();
  expect(fs.readdirSync(work)).toEqual(localNames);
  expect(fs.readdirSync(shared)).toEqual([]);
  expect(notes.join('\n')).toContain('Injected short pack write');
  vi.restoreAllMocks();
  const checkSuccessIo = watchPackIo();
  const reader = share();
  // A crash mid-copy can leave a short file under a pack name; readers must not trust it.
  publisher.publish(deal, [record(id)], 1);
  const [whole] = fs.readdirSync(shared);
  const head = Buffer.alloc(200);
  const fd = fs.openSync(path.join(shared, whole), 'r');
  fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  fs.writeFileSync(path.join(shared, whole.replace(/-[a-z0-9]{8}\.bin$/, '-crashed1.bin')), head);
  reader.refresh(deal, 1);
  expect(reader.candidates(deal, id, 1)).toHaveLength(1);
  expect(fs.readdirSync(work)).toEqual(localNames);
  expect(fs.readdirSync(shared)).toHaveLength(2);
  reader.refresh(deal, 1);
  checkRows(reader, id, blocks * rowsPerBlock);
  checkSuccessIo();
});

type Entry = { docId: string; offset: number; length: number; rows: number };
type Directory = {
  format: number; dealId: string; tier: string; key: string; dimensions: number; docs: Entry[];
};

function fixture(edit: (directory: Directory) => void = () => {}, value = 1, garbage = false): string {
  const temp = path.join(work, 'fixture');
  const fd = fs.openSync(temp, 'w');
  const docs: Entry[] = [];
  let offset = 0;
  try {
    for (let index = 0; index < 100; index++) {
      const id = docId(index);
      const vectors = Buffer.alloc(dimensions * 4);
      vectors.writeFloatLE(index === 0 ? value : 1);
      const batch = writeFrame(fd, offset, { id, kind: 'batch' }, vectors);
      const commit = writeFrame(fd, batch.end, { id, kind: 'commit', parts: 1 }, empty);
      docs.push({ docId: id, offset, length: commit.end - offset, rows: 1 });
      offset = commit.end;
    }
    const directory = { format: 1, dealId: deal, tier: 'small', key, dimensions, docs };
    if (garbage) {
      fs.writeSync(fd, 'extra');
      docs[99].length += 5;
      offset += 5;
    }
    edit(directory);
    writeDirectory(fd, offset, directory);
  } finally {
    fs.closeSync(fd);
  }
  const hash = createHash('sha256').update(fs.readFileSync(temp)).digest('hex');
  const name = `meaning-pack1-small-${key}-dealone-${hash}-00000000.bin`;
  fs.renameSync(temp, path.join(shared, name));
  return name;
}

it.each([
  ['wrong deal', (d: Directory) => { d.dealId = 'other'; }, 'directory identity'],
  ['wrong key', (d: Directory) => { d.key = 'wrong'; }, 'directory identity'],
  ['wrong tier', (d: Directory) => { d.tier = 'medium'; }, 'directory identity'],
  ['wrong dimensions', (d: Directory) => { d.dimensions++; }, 'directory identity'],
  ['duplicate ID', (d: Directory) => { d.docs[1].docId = docId(0); }, 'directory range'],
  ['overlap', (d: Directory) => { d.docs[1].offset--; }, 'directory range'],
  ['out-of-file range', (d: Directory) => { d.docs[99].length += 8192; }, 'directory range'],
  ['zero rows', (d: Directory) => { d.docs[0].rows = 0; }, 'directory range'],
] as const)('rejects a directory with %s', (_label, edit, reason) => {
  fixture(edit);
  const reader = share();
  reader.refresh(deal, 1);
  expect(reader.candidates(deal, docId(0), 1)).toEqual([]);
  expect(notes.join('\n')).toContain(reason);
  fixture();
  reader.endPass(1);
  reader.refresh(deal, 2);
  checkRows(reader, docId(1), 1, rowsPerBlock, 2);
});

it.each([
  ['a false document ID', (d: Directory) => { d.docs[0].docId = docId(1000); }, 1, false, 'record document ID'],
  ['a false row count', (d: Directory) => { d.docs[0].rows++; }, 1, false, 'record row count'],
  ['a NaN row', () => {}, NaN, false, 'invalid vectors'],
  ['trailing garbage', () => {}, 1, true, 'record end'],
] as const)('rejects %s and adopts an unaffected record', (label, edit, value, garbage, reason) => {
  fixture(edit, value, garbage);
  const reader = share();
  reader.refresh(deal, 1);
  const badId = label === 'a false document ID' ? docId(1000) : docId(garbage ? 99 : 0);
  const [candidate] = reader.candidates(deal, badId, 1);
  expect(candidate).toBeDefined();
  const into = vi.fn();
  expect(reader.adopt(deal, candidate, into, 1)).toBe(false);
  expect(into).not.toHaveBeenCalled();
  expect(notes.join('\n')).toContain(reason);
  checkRows(reader, docId(1), 1);
});

it('skips a pack cut short', () => {
  const name = fixture();
  const file = path.join(shared, name);
  fs.truncateSync(file, fs.statSync(file).size - 1);
  const reader = share();
  reader.refresh(deal, 1);
  expect(reader.candidates(deal, docId(0), 1)).toEqual([]);
  expect(notes.join('\n')).toContain('directory');
  expect(fs.readdirSync(shared)).toEqual([name]);
});

it('skips a flipped byte and adopts the next candidate in sorted name order', () => {
  const name = fixture();
  const good = name.replace('00000000.bin', '11111111.bin');
  fs.copyFileSync(path.join(shared, name), path.join(shared, good));
  const fd = fs.openSync(path.join(shared, name), 'r+');
  try {
    fs.writeSync(fd, Buffer.from([0xff]), 0, 1, 100);
  } finally {
    fs.closeSync(fd);
  }
  const reader = share();
  reader.refresh(deal, 1);
  const candidates = reader.candidates(deal, docId(0), 1);
  expect(candidates).toHaveLength(2);
  expect(reader.adopt(deal, candidates[0], vi.fn(), 1)).toBe(false);
  expect(notes.join('\n')).toContain('pack checksum');
  checkRows(reader, docId(0), 1);
  expect(fs.readdirSync(shared).sort()).toEqual([name, good]);
});

it('reads a conflict-suffix copy', () => {
  const name = fixture();
  const conflict = name.replace('.bin', ' - Copy.bin');
  fs.renameSync(path.join(shared, name), path.join(shared, conflict));
  const reader = share();
  reader.refresh(deal, 1);
  checkRows(reader, docId(0), 1);
});

it('keeps both immutable candidates when two PCs publish the same document', () => {
  const id = docId(1);
  add(id, 5);
  share().publish(deal, [record(id)], 1);
  share().publish(deal, [record(id)], 1);
  const reader = share();
  reader.refresh(deal, 1);
  expect(reader.candidates(deal, id, 1)).toHaveLength(2);
  checkRows(reader, id, 5 * rowsPerBlock);
  expect(fs.readdirSync(shared)).toHaveLength(2);
});

it('rejects a same-size swap after hashing with valid frames and different vectors', () => {
  const original = path.join(shared, fixture());
  const replacement = path.join(shared, fixture(undefined, -1));
  const staged = path.join(work, 'replacement');
  fs.renameSync(replacement, staged);
  const reader = share();
  reader.refresh(deal, 1);
  const [candidate] = reader.candidates(deal, docId(0), 1);
  const read = fs.readSync;
  const originalStat = fs.statSync(original);
  const length = originalStat.size;
  expect(fs.statSync(staged).size).toBe(length);
  fs.utimesSync(staged, originalStat.atime, originalStat.mtime);
  let swapped = false;
  vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof read>) => {
    const count = Reflect.apply(read, fs, args) as number;
    const position = Number((args as unknown[])[4]);
    if (!swapped && position + count === length) {
      fs.renameSync(original, path.join(work, 'original'));
      fs.renameSync(staged, original);
      swapped = true;
    }
    return count;
  }) as typeof read);
  const into = vi.fn();
  expect(reader.adopt(deal, candidate, into, 1)).toBe(false);
  expect(swapped).toBe(true);
  expect(into).not.toHaveBeenCalled();
  expect(notes.join('\n')).toContain('pack changed');
});

it('gives one key to a checksum list with either line ending', () => {
  const lf = fs.mkdtempSync(path.join(root, 'lf-'));
  const crlf = fs.mkdtempSync(path.join(root, 'crlf-'));
  fs.writeFileSync(path.join(lf, 'SHA256SUMS'), 'aa  one\nbb  two\n');
  fs.writeFileSync(path.join(crlf, 'SHA256SUMS'), 'aa  one\r\nbb  two\r\n');
  expect(meaningShareKey(crlf)).toBe(meaningShareKey(lf));
});

it('pins the model key, windowing, pooling, prefixes and precision', () => {
  expect(meaningShareKey('vendor/meaning-models')).toBe('016bc6e94dee5ab3');
  expect([...meaningWindows(['a', 'b', 'c', 'd', 'e', 'f'])]).toEqual(['a b c', 'c d e', 'e f']);
  expect(meaningModelSpec('small')).toEqual({
    dimensions: 384,
    pooling: 'cls',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    passagePrefix: '',
  });
  expect(meaningModelSpec('medium')).toEqual({
    dimensions: 768,
    pooling: 'mean',
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
  });
  expect(MEANING_PRECISION).toBe('q8');
});

it('keeps a suspended pass listing while two newer passes see delivered packs', () => {
  fixture();
  const reader = share();
  const list = vi.spyOn(fs, 'readdirSync');
  reader.refresh(deal, 1);
  fixture(undefined, -1);
  reader.refresh(deal, 2);
  fixture(undefined, 0);
  reader.refresh(deal, 3);
  reader.refresh(deal, 1);
  expect(list).toHaveBeenCalledTimes(3);
  expect(reader.candidates(deal, docId(0), 1)).toHaveLength(1);
  expect(reader.candidates(deal, docId(0), 2)).toHaveLength(2);
  expect(reader.candidates(deal, docId(0), 3)).toHaveLength(3);
  reader.endPass(1);
  expect(reader.candidates(deal, docId(0), 1)).toEqual([]);
});

it.each(['EIO', 'short read'])('retries a pack after a transient %s on the next pass', (fault) => {
  fixture();
  const reader = share();
  reader.refresh(deal, 1);
  const id = docId(0);
  const [candidate] = reader.candidates(deal, id, 1);
  const read = vi.spyOn(fs, 'readSync').mockImplementationOnce(() => {
    if (fault === 'short read') return 0;
    throw Object.assign(new Error('Temporary pack read failure'), { code: fault });
  });
  expect(reader.adopt(deal, candidate, vi.fn(), 1)).toBe(false);
  read.mockRestore();
  expect(reader.candidates(deal, id, 1)).toEqual([]);
  const next = share();
  next.refresh(deal, 2);
  const [retry] = next.candidates(deal, id, 2);
  expect(retry).toBeDefined();
  expect(next.adopt(deal, retry, vi.fn(), 2)).toBe(true);
});

it('propagates the local sink error and permits retrying the candidate in the same pass', () => {
  fixture();
  const reader = share();
  reader.refresh(deal, 1);
  const [candidate] = reader.candidates(deal, docId(0), 1);
  const error = new Error('Local index write failed');
  expect(() => reader.adopt(deal, candidate, () => { throw error; }, 1)).toThrow(error);
  expect(reader.adopt(deal, candidate, vi.fn(), 1)).toBe(true);
});

it('reports a zero-byte read as a typed short read', () => {
  const fd = fs.openSync(path.join(shared, fixture()), 'r');
  try {
    expect(() => readAll(fd, Buffer.alloc(1), 1, fs.fstatSync(fd).size))
      .toThrow(expect.objectContaining({ constructor: expect.objectContaining({ name: 'ShortRead' }) }));
  } finally {
    fs.closeSync(fd);
  }
});
