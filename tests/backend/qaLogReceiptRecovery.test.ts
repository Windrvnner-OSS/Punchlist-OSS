import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { restoreWorkingLog } from '../../src/backend/qaLogPublication';
import { workingPrefix } from '../../src/backend/qaLogReceipts';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { readZip } from '../../src/backend/zipParts';
import { render } from '../../src/cli/output';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { makeLogStore } from '../app/qaLogFixture';
import { sha256 } from '../../src/domain/sha256';
import { later } from './qaLogWorkingFiles';

const file = 'Q&A.xlsx';
const sheet = 'Sheet';
const choice = { sheet, headerRow: 1 };
const original = fs.readFileSync(new URL('../fixtures/excel-1900.xlsx', import.meta.url));
const steps = [{ kind: 'cell' as const, row: 1, col: 1, value: 'Updated' }];
const proposed = Buffer.from(editXlsx(original, sheet, steps));
const peer = Buffer.from(editXlsx(original, sheet, [{ ...steps[0], value: 'Peer answer' }]));
const partial = proposed.subarray(0, proposed.length - 22);
const convert = Object.assign(() => Promise.reject(new Error('Unexpected conversion')), {
  id: 'test',
  sheets: async (workbook: string) => {
    readZip(fs.readFileSync(workbook));
    return [{ name: sheet, grid: [['Question', 'Response'], ['Permit?', 'Yes']] }];
  },
});
const logs = nodeQaLogs({ convert });
let folder: string;
let live: string;
let staged: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-receipt-recovery-'));
  live = path.join(folder, file);
  staged = path.join(folder, 'staged.xlsx');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(folder, { recursive: true, force: true });
});

function pending(bytes?: Buffer, recovery = false): void {
  fs.writeFileSync(staged, proposed);
  const receipt = { source: path.basename(staged), full: sha256(proposed), original: sha256(original), recovery };
  fs.writeFileSync(path.join(folder, workingPrefix(file) + 'interrupted.pending'), JSON.stringify(receipt));
  if (bytes) fs.writeFileSync(live, bytes);
}

it.each(['read', 'save'] as const)('keeps a truncated live XLSX and exposes both causes on %s', async (operation) => {
  pending(partial);
  const location = { folder, file };
  const run = () => operation === 'read'
    ? logs.read(location, choice) : logs.save({ ...location, sheet, steps, stamp: sha256(partial) });
  fs.unlinkSync(path.join(folder, workingPrefix(file) + 'interrupted.pending'));
  const baseline = await run();
  if (baseline.ok) throw new Error('Expected archive error');
  pending(partial);

  const result = await run();
  if (result.ok) throw new Error('Expected archive error with the recovery location');
  expect(result.error.message).toContain(staged);
  expect(result.error.message).toContain(baseline.error.message.split(': ').at(-1));
  expect(fs.readFileSync(live)).toEqual(partial);
  expect(fs.readFileSync(staged)).toEqual(proposed);
});

it('never moves the stale prefix, including while a peer still holds the inode', async () => {
  pending(partial);
  later();
  const handle = fs.openSync(live, 'r+');
  try {
    const stamp = await logs.stamp({ folder, file });
    expect(stamp).toEqual({ ok: true, value: sha256(partial) });
    fs.ftruncateSync(handle, 0);
    fs.writeFileSync(handle, peer);
    expect(fs.readFileSync(live)).toEqual(peer);
    expect(fs.readFileSync(staged)).toEqual(proposed);
  } finally {
    fs.closeSync(handle);
  }
});

it('reads and saves the peer workbook normally even when the staged file is missing', async () => {
  pending(peer);
  fs.unlinkSync(staged);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await logs.read({ folder, file }, choice)).toMatchObject({ ok: true, value: { stamp: sha256(peer) } });
  }
  expect(await logs.save({ folder, file, sheet, steps, stamp: sha256(peer) }))
    .toMatchObject({ ok: true, value: { status: 'written' } });
  expect(await logs.read({ folder, file }, choice)).toMatchObject({ ok: true, value: { stamp: sha256(proposed) } });
});

it('reports the exact restore failure to the caller and CLI', async () => {
  pending(undefined, true);
  const detail = 'Share disconnected while opening the exclusive Q&A copy';
  const open = fs.openSync;
  const fault = vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (name === live && flags === 'wx') throw Object.assign(new Error(detail), { code: 'EIO' });
    return open(name, flags, mode);
  });
  const result = await logs.read({ folder, file }, choice);
  if (result.ok) throw new Error('Expected the restore failure');
  expect(result.error.kind).toBe('failed');
  expect(result.error.message).toContain(detail);
  await expectCliRestoreError(result.error.message);
  expect(fs.existsSync(live)).toBe(false);
  expect(fs.readFileSync(staged)).toEqual(proposed);

  fault.mockRestore();
  expect(await logs.stamp({ folder, file })).toEqual({ ok: true, value: sha256(proposed) });
  expect(fs.readFileSync(staged)).toEqual(proposed);
});

async function expectCliRestoreError(message: string): Promise<void> {
  const { store, dealId } = await makeLogStore(logs, live);
  const session = createCatalogSession(store);
  try {
    const retry = await session.dispatch({ name: 'RetryQaLog', input: { dealId } });
    expect(retry).toMatchObject({ ok: true, value: { data: { kind: 'failed', error: { message } } } });
    for (const format of ['text', 'json'] as const) {
      expect(render('log', null, retry, format).text).toContain(message.replaceAll('\\', '\\\\'));
    }
  } finally {
    session.dispose();
    store.closing();
  }
}

it.each(['owner only', 'owner and peer workbook'])('honors a late %s at the exclusive claim', async (arrival) => {
  pending(undefined, true);
  const owner = path.join(folder, '~$' + file);
  const open = fs.openSync;
  let arrived = false;
  vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (name === live && flags === 'wx' && !arrived) {
      arrived = true;
      fs.writeFileSync(owner, 'Office owner');
      if (arrival === 'owner and peer workbook') fs.writeFileSync(live, peer, { flag: 'wx' });
    }
    return open(name, flags, mode);
  });
  const result = await logs.stamp({ folder, file });
  expect(fs.readFileSync(owner, 'utf8')).toBe('Office owner');
  expect(fs.readFileSync(staged)).toEqual(proposed);
  if (arrival === 'owner only') {
    expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(fs.existsSync(live)).toBe(false);
  } else {
    expect(result).toEqual({ ok: true, value: sha256(peer) });
    expect(fs.readFileSync(live)).toEqual(peer);
  }
});

it('does not restore a missing log from an ordinary publication receipt', async () => {
  pending();
  expect(await logs.stamp({ folder, file })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(fs.existsSync(live)).toBe(false);
  expect(fs.readFileSync(staged)).toEqual(proposed);
});

it('settles an exact live match without removing the retained source', async () => {
  pending(proposed);
  expect(await logs.stamp({ folder, file })).toEqual({ ok: true, value: sha256(proposed) });
  expect(fs.existsSync(path.join(folder, workingPrefix(file) + 'interrupted.settled'))).toBe(true);
  fs.unlinkSync(live);
  expect(fs.readFileSync(staged)).toEqual(proposed);
});

it('keeps the recovery intent of a restore that an owner refused, so a later read restores it', async () => {
  fs.writeFileSync(staged, proposed);
  const owner = path.join(folder, `.~lock.${file}#`);
  fs.writeFileSync(owner, ',sam,pc2,05.01.2026 09:00,file:///x;');
  expect(restoreWorkingLog(staged, live, true)).toBe(false);
  const names = fs.readdirSync(folder).filter((name) => name.startsWith(workingPrefix(file)));
  expect(names.filter((name) => name.endsWith('.settled'))).toEqual([]);
  expect(names.filter((name) => name.endsWith('.pending'))).toHaveLength(1);
  fs.unlinkSync(owner);
  expect(await logs.stamp({ folder, file })).toEqual({ ok: true, value: sha256(proposed) });
  expect(fs.readFileSync(live)).toEqual(proposed);
});
