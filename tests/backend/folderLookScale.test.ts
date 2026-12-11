import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { folder, pc, put, tmp, val } from './docsKit';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const csv = (value: number | string) => `Item,Value\nline ${value},${value}\n`;

/** Count content opens in the data room. Listing a folder opens none. */
function opened(room: string) {
  const open = vi.spyOn(fs, 'openSync');
  const stream = vi.spyOn(fs, 'createReadStream');
  const n = { count: 0 };
  return {
    n,
    restore() {
      const inRoom = ([file]: [unknown, ...unknown[]]) => typeof file === 'string' && file.startsWith(room);
      n.count = open.mock.calls.filter(inRoom).length + stream.mock.calls.filter(inRoom).length;
      open.mockRestore();
      stream.mockRestore();
    },
  };
}

it('lists a 3,000-file room without opening documents and re-reads only changed files', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 3000; i++) put(vdr, `${String(i % 30).padStart(2, '0')} Section/Doc ${i}.csv`, csv(i));
  const x = pc(root, 'A', undefined, { convert: null });
  const names = () => x.docs.records('d1').map(({ rel }) => rel);
  expect(val(await x.docs.freshen!('d1'))).toBe('unknown');
  val(await x.docs.index('d1', [folder(vdr)]));
  await x.docs.settled('d1');
  expect(names()).toHaveLength(3000);
  expect(x.done).toEqual(['d1']);

  const lines = () => x.shared.read('docs-A-d1.jsonl')?.length ?? 0;
  const before = lines();
  let spy = opened(vdr);
  const metadata = [
    vi.spyOn(fs.promises, 'readdir'),
    vi.spyOn(fs.promises, 'stat'),
    vi.spyOn(fs, 'readdirSync'),
    vi.spyOn(fs, 'statSync'),
    vi.spyOn(fs, 'lstatSync'),
  ];
  const started = Date.now();
  try {
    expect(val(await x.docs.freshen!('d1'))).toBe('same');
    const calls = metadata.map((method) =>
      method.mock.calls.filter(([file]) => typeof file === 'string' && file.startsWith(vdr)).length);
    expect(calls).toEqual([31, 3_000, 0, 1, 0]);
  } finally {
    spy.restore();
    for (const method of metadata) method.mockRestore();
  }
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(spy.n.count).toBe(0);
  expect(lines()).toBe(before);
  expect(x.done).toEqual(['d1']);

  put(vdr, '05 Section/Model audit report.csv', csv('audit'));
  put(vdr, '07 Section/Doc 7.csv', csv('seven, revised'));
  fs.rmSync(path.join(vdr, '09 Section/Doc 9.csv'));
  spy = opened(vdr);
  try {
    expect(val(await x.docs.freshen!('d1'))).toBe('running');
    await x.docs.settled('d1');
  } finally {
    spy.restore();
  }
  expect(spy.n.count).toBeLessThanOrEqual(4);
  const now = names();
  expect(now).toContain('05 Section/Model audit report.csv');
  expect(now).not.toContain('09 Section/Doc 9.csv');
  expect(now).toHaveLength(3000);
  expect(x.docs.records('d1').filter(({ rel }) => rel === '07 Section/Doc 7.csv')).toHaveLength(1);
  expect(x.done).toEqual(['d1', 'd1']);
  expect(val(await x.docs.poll('d1'))).toMatchObject({ done: true, folders: [{ files: 3000, indexed: 3000 }] });
  expect(val(await x.docs.freshen!('d1'))).toBe('same');
}, 120000);
