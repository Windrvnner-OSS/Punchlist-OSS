import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { isRetainedStagingFolder } from '../../src/backend/temporaryFile.mjs';
import { idOf, pc, pdf, tmp } from './docsKit';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

it('keeps a complete attachment when a partial copy cannot be moved and retries the same bytes', async () => {
  const root = tmp();
  const office = pc(root, 'office');
  const file = { name: 'Consent.pdf', bytes: pdf('consent') };
  const target = path.join(root, 'shared', 'attachments', 'd1', 'office', `${idOf(file.bytes)}.pdf`);
  const open = fs.openSync;
  const link = fs.linkSync;
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  let staged = '';
  let fd: number | undefined;
  const busy = (message: string) => Object.assign(new Error(message), { code: 'EBUSY' });
  const linkFault = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to !== target) return link(from, to);
    const parent = path.dirname(target);
    const retained = fs.readdirSync(parent).find(isRetainedStagingFolder);
    if (!retained) throw new Error('The full attachment was not staged');
    staged = path.join(parent, retained, path.basename(target));
    throw Object.assign(new Error('The share does not support hard links'), { code: 'EOPNOTSUPP' });
  });
  const openFault = vi.spyOn(fs, 'openSync').mockImplementation((at, flags, mode) => {
    const opened = open(at, flags, mode);
    if (at === target && flags === 'wx') fd = opened;
    return opened;
  });
  const writeFault = vi.spyOn(fs, 'writeFileSync').mockImplementation((at, bytes, options) => {
    if (at !== fd || fd === undefined) return write(at, bytes, options);
    write(at, file.bytes.subarray(0, 12));
    throw busy('The exclusive copy stopped partway');
  });
  const moveFault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === target) throw busy('The partial copy could not be moved');
    rename(from, to);
  });
  try {
    const result = await office.docs.attach('d1', file);
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error.message).toContain(staged);
    expect(fs.readFileSync(target)).toEqual(Buffer.from(file.bytes.subarray(0, 12)));
    expect.soft(fs.existsSync(staged)).toBe(true);
    if (fs.existsSync(staged)) expect(fs.readFileSync(staged)).toEqual(Buffer.from(file.bytes));
    expect(office.docs.records('d1')).toEqual([]);
  } finally {
    moveFault.mockRestore();
    writeFault.mockRestore();
    openFault.mockRestore();
    linkFault.mockRestore();
  }
  expect(await pc(root, 'office').docs.attach('d1', file)).toMatchObject({ ok: true });
  expect(fs.readFileSync(target)).toEqual(Buffer.from(file.bytes));
}, processTimeout);

it('keeps the staged attachment when a peer takes the destination during a linkless copy', async () => {
  const root = tmp();
  const office = pc(root, 'office');
  const file = { name: 'Consent.pdf', bytes: pdf('consent') };
  const target = path.join(root, 'shared', 'attachments', 'd1', 'office', `${idOf(file.bytes)}.pdf`);
  const moved = path.join(path.dirname(target), 'moved.pdf');
  const peer = pdf('peer');
  const link = fs.linkSync;
  const open = fs.openSync;
  const flush = fs.fsyncSync;
  let staged = '';
  let targetHandle: number | undefined;
  const linkFault = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to !== target) return link(from, to);
    const parent = path.dirname(target);
    const retained = fs.readdirSync(parent).find(isRetainedStagingFolder);
    if (!retained) throw new Error('The full attachment was not staged');
    staged = path.join(parent, retained, path.basename(target));
    throw Object.assign(new Error('The share does not support hard links'), { code: 'EOPNOTSUPP' });
  });
  const openFault = vi.spyOn(fs, 'openSync').mockImplementation((at, flags, mode) => {
    const handle = open(at, flags, mode);
    if (at === target && flags === 'wx') targetHandle = handle;
    return handle;
  });
  const flushRace = vi.spyOn(fs, 'fsyncSync').mockImplementation((handle) => {
    flush(handle);
    if (handle !== targetHandle) return;
    targetHandle = undefined;
    fs.renameSync(target, moved);
    fs.writeFileSync(target, peer);
  });
  try {
    const result = await office.docs.attach('d1', file);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(staged) } });
    expect(fs.readFileSync(target)).toEqual(Buffer.from(peer));
    expect(fs.readFileSync(staged)).toEqual(Buffer.from(file.bytes));
    expect(office.docs.records('d1')).toEqual([]);
  } finally {
    flushRace.mockRestore();
    openFault.mockRestore();
    linkFault.mockRestore();
  }
}, processTimeout);

it('keeps the staged attachment independent if the share refuses cleanup after publication', async () => {
  const root = tmp();
  const office = pc(root, 'office');
  const file = { name: 'Consent.pdf', bytes: pdf('consent') };
  const target = path.join(root, 'shared', 'attachments', 'd1', 'office', `${idOf(file.bytes)}.pdf`);
  const remove = fs.rmSync;
  let retained: string | undefined;
  const fault = vi.spyOn(fs, 'rmSync').mockImplementation((at, options) => {
    const name = String(at);
    if (path.dirname(name) === path.dirname(target) && path.basename(name).startsWith('~punchlist-retained-stage-')) {
      retained = path.join(name, path.basename(target));
      throw new Error('The share refused attachment staging cleanup');
    }
    remove(at, options);
  });
  try {
    await office.docs.attach('d1', file);
  } finally {
    fault.mockRestore();
  }
  expect(retained).toBeDefined();
  fs.writeFileSync(target, 'peer edited the attachment');
  expect(fs.readFileSync(retained!)).toEqual(Buffer.from(file.bytes));
}, processTimeout);
