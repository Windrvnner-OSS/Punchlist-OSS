import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keptEdits, restoreAside, saveLog, settleKept, sha256 } from '../../src/backend/qaLogFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { workingPrefix } from '../../src/backend/qaLogReceipts';
import { errorText } from '../../src/domain/result';
import { asideFixtureName, datedWorkbookNames, later } from './qaLogWorkingFiles';
import { stagedLogs } from './qaLogInterruptedSaveFixture';

const file = 'Q&A.csv';
const original = Buffer.from('Question,Response\nPermit issued?,Yes\n');
const proposed = Buffer.from('Question,Response\nPermit issued?,Pending\nConsent signed?,Yes\n');
let folder: string;
let live: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-receipts-'));
  live = path.join(folder, file);
  fs.writeFileSync(live, original);
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
    if (target === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
    return link(source, target);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(folder, { recursive: true, force: true });
});

const save = () => saveLog({ folder, file, bytes: proposed, was: sha256(original), at: new Date() });

it('leaves a peer receipt unsettled and keeps the staged workbook when receipt placement is refused', () => {
  const rename = fs.renameSync;
  let pending = '';
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to).endsWith('.pending') && !pending) {
      pending = String(to);
      fs.writeFileSync(pending, 'peer receipt');
      throw Object.assign(new Error('Receipt rename refused'), { code: 'EBUSY' });
    }
    rename(from, to);
  });

  expect(() => save()).toThrow(
    expect.toSatisfy((error: unknown) => errorText(error).includes('Receipt rename refused')),
  );
  expect(fs.readFileSync(pending, 'utf8')).toBe('peer receipt');
  expect(fs.existsSync(pending.replace(/\.pending$/, '.settled'))).toBe(false);
  expect(fs.readFileSync(live)).toEqual(original);
  expect(stagedLogs(folder)).toEqual([proposed]);
});

it('does not publish an incomplete pending receipt when recording the intent fails', async () => {
  const write = fs.writeFileSync;
  const fault = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, bytes, options) => {
    if (typeof target === 'string' && /\.pending(?:\.|$)/.test(target) && String(bytes).includes('"original"')) {
      write(target, '{"source":', options);
      throw Object.assign(new Error('Interrupted receipt write'), { code: 'EIO' });
    }
    return write(target, bytes, options);
  });

  expect(() => save()).toThrow('Interrupted receipt write');
  fault.mockRestore();
  expect(fs.readFileSync(live)).toEqual(original);
  expect(await nodeQaLogs({}).stamp({ folder, file })).toEqual({ ok: true, value: sha256(original) });
});

it.each(['replace an answer', 'delete the final row'])(
  'keeps the full workbook when a peer can %s after receipt settlement fails',
  async (edit) => checkPeerEditAfterSettlementFailure(edit === 'delete the final row'),
);

async function checkPeerEditAfterSettlementFailure(deleteLast: boolean) {
  const open = fs.openSync;
  const fault = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
    if (typeof target === 'string' && target.endsWith('.settled')) {
      throw Object.assign(new Error('Share refused settlement'), { code: 'EIO' });
    }
    return open(target, flags, mode);
  });

  expect(() => {
    try {
      save();
    } catch (error) {
      throw new Error(errorText(error), { cause: error });
    }
  }).toThrow('Share refused settlement');
  expect(fs.readFileSync(live)).toEqual(proposed);
  const pending = fs.readdirSync(folder).find((name) => name.endsWith('.pending'));
  if (!pending) throw new Error('Expected a receipt naming the recovery workbook');
  const { source } = JSON.parse(fs.readFileSync(path.join(folder, pending), 'utf8'));
  expect(fs.readFileSync(path.resolve(folder, source))).toEqual(proposed);

  fault.mockRestore();
  const logs = nodeQaLogs({});
  if (deleteLast) expect(await logs.stamp({ folder, file })).toEqual({ ok: true, value: sha256(proposed) });
  const peer = Buffer.from(`Question,Response\nPermit issued?,${deleteLast ? 'Pending' : 'See signed permit'}\n`);
  fs.writeFileSync(live, peer);
  expect(await logs.stamp({ folder, file })).toEqual({ ok: true, value: sha256(peer) });
  expect(fs.readFileSync(path.resolve(folder, source))).toEqual(proposed);
}

it.each(['hard links', 'linkless copies'])('leaves no new shared working files with %s', (method) => {
  if (method === 'hard links') vi.mocked(fs.linkSync).mockRestore();
  const versions = [original];
  for (let index = 0; index < 4; index++) {
    const next = Buffer.concat([versions.at(-1)!, Buffer.from(`Facility ${index + 1} signed?,Pending\n`)]);
    const result = saveLog({ folder, file, bytes: next, was: sha256(versions.at(-1)!), at: new Date() });
    expect(result.status).toBe('written');
    versions.push(next);
  }
  expect(fs.readdirSync(folder).sort()).toEqual(['01. Archive', file]);
  const archive = path.join(folder, '01. Archive');
  const archived = datedWorkbookNames(archive).map((name) => fs.readFileSync(path.join(archive, name)));
  expect(archived).toHaveLength(4);
  expect(archived).toEqual(expect.arrayContaining(versions.slice(0, 4)));
  expect(fs.readFileSync(live)).toEqual(versions.at(-1));
});

it('keeps edits through the replaced workbook handle without leaving it beside the log', () => {
  const handle = fs.openSync(live, 'r+');
  const lateEdit = Buffer.from('Question,Response\nPermit issued?,Reviewed after the update\n');
  try {
    expect(save().status).toBe('written');
    fs.ftruncateSync(handle, 0);
    fs.writeSync(handle, lateEdit, 0, lateEdit.length, 0);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  expect(fs.readdirSync(folder).sort()).toEqual(['01. Archive', file]);
  const archive = path.join(folder, '01. Archive');
  const archived = fs.readdirSync(archive, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name)));
  expect(archived).toEqual(expect.arrayContaining([original, lateEdit]));
  expect(fs.readFileSync(live)).toEqual(proposed);
  later();
  expect(keptEdits(folder, file)).toMatchObject([{ hash: sha256(lateEdit), base: { hash: sha256(original) } }]);
});

it('reads the unchanged workbook when a refused writer retires its receipt during the read', async () => {
  const pending = path.join(folder, workingPrefix(file) + 'retiring.pending');
  const receipt = { source: 'staged.csv', full: sha256(proposed), original: sha256(original) };
  fs.writeFileSync(pending, JSON.stringify(receipt));
  const read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation((name, options) => {
    const bytes = Reflect.apply(read, fs, [name, options]);
    if (name === live) fs.unlinkSync(pending);
    return bytes;
  });
  expect(await nodeQaLogs({}).stamp({ folder, file })).toEqual({ ok: true, value: sha256(original) });
});

it('rejects a partial snapshot when a linkless write starts and retires between receipt listings', async () => {
  const pending = path.join(folder, workingPrefix(file) + 'retiring.pending');
  const read = fs.readFileSync;
  let publishing = true;
  vi.spyOn(fs, 'readFileSync').mockImplementation((name, options) => {
    if (name !== live || !publishing) return Reflect.apply(read, fs, [name, options]);
    publishing = false;
    fs.writeFileSync(pending, JSON.stringify({ source: 'staged.csv', full: sha256(proposed) }));
    fs.writeFileSync(live, proposed.subarray(0, proposed.length - 5));
    const partial = Reflect.apply(read, fs, [name, options]);
    fs.writeFileSync(live, proposed);
    fs.unlinkSync(pending);
    return partial;
  });
  const logs = nodeQaLogs({});
  expect(await logs.stamp({ folder, file })).toMatchObject({ ok: false });
  expect(await logs.stamp({ folder, file })).toEqual({ ok: true, value: sha256(proposed) });
});

it('files a late workbook edit even after another archive becomes preferred', () => {
  const archive = path.join(folder, 'Old');
  const working = path.join(archive, 'Moved workbooks', '~punchlist-recovery-abcdef');
  fs.mkdirSync(working, { recursive: true });
  const base = path.join(archive, 'Q&A 2026-11-17 1000.csv');
  fs.writeFileSync(base, original);
  const recovered = path.join(working, asideFixtureName(file, { base: original }));
  const peer = Buffer.from('Question,Response\nPermit issued?,Awaiting countersignature\n');
  fs.writeFileSync(recovered, peer);
  fs.mkdirSync(path.join(folder, 'Archive'));
  later();

  const name = path.relative(folder, recovered);
  const kept = keptEdits(folder, file);
  expect(kept).toEqual([{ name, hash: sha256(peer), base: { file: base, hash: sha256(original) } }]);
  expect(settleKept(folder, file, kept)).toEqual([name]);
  expect(keptEdits(folder, file)).toEqual([]);
  expect(fs.readFileSync(recovered)).toEqual(peer);
});

it('does not read a directory named like a retained workbook', () => {
  const directory = path.join(folder, asideFixtureName(file));
  fs.mkdirSync(directory);
  later();
  const read = vi.spyOn(fs, 'readFileSync');
  expect(keptEdits(folder, file)).toEqual([]);
  expect(read.mock.calls.some(([name]) => name === directory)).toBe(false);
  expect(fs.statSync(directory).isDirectory()).toBe(true);
});

it('does not read a directory as a candidate for restoring a missing workbook', () => {
  const directory = path.join(folder, asideFixtureName(file));
  fs.mkdirSync(directory);
  fs.unlinkSync(live);
  const read = vi.spyOn(fs, 'readFileSync');
  expect(restoreAside(folder, file)).toBe(false);
  expect(read.mock.calls.some(([name]) => name === directory)).toBe(false);
  expect(fs.statSync(directory).isDirectory()).toBe(true);
});

it('keeps the staged workbook independent if cleanup is refused after hard-link publication', () => {
  vi.mocked(fs.linkSync).mockRestore();
  const remove = fs.rmSync;
  let retained: string | undefined;
  const fault = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    const name = String(target);
    if (name.endsWith('.tmp') && path.basename(path.dirname(name)).startsWith('~punchlist-retained-stage-')) {
      retained = name;
      throw new Error('The share refused to remove the staged workbook');
    }
    remove(target, options);
  });
  try {
    expect(save()).toMatchObject({ status: 'written' });
  } finally {
    fault.mockRestore();
  }
  expect(retained).toBeDefined();
  fs.writeFileSync(live, 'peer edited the workbook');
  expect(fs.readFileSync(retained!)).toEqual(proposed);
});
