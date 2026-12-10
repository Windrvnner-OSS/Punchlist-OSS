import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { errorChainText } from '../../src/domain/result';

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
  const write = fs.writeFileSync;
  const fault = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, bytes, options) => {
    if (typeof target === 'string' && target.endsWith('.settled')) {
      throw Object.assign(new Error('Share refused settlement'), { code: 'EIO' });
    }
    return write(target, bytes, options);
  });

  expect(() => {
    try {
      save();
    } catch (error) {
      throw new Error(errorChainText(error), { cause: error });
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
