// @vitest-environment node
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { GetDocument, ListDocuments } from '../../src/app/actions/readDocuments';
import { emptyDeal, make } from '../app/dealKit';
import { EYR, FA, folder, idOf, later, pc, put, room, standInConverter, tmp, val } from './docsKit';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

async function index(computer: ReturnType<typeof pc>, vdr: string) {
  val(await computer.docs.index('d1', [folder(vdr)]));
  await computer.docs.settled('d1');
  return val(await computer.docs.poll('d1'));
}

it('names all nine files that could not be converted', async () => {
  const { root, vdr } = room();
  const names = Array.from({ length: 9 }, (_, index) => `04 Corporate/Locked minutes ${index + 1}.docx`);
  for (const name of names) put(vdr, name, `protected ${name}`);
  const computer = pc(root, 'office', undefined, { index: true });
  const progress = await index(computer, vdr);
  expect(progress.log).toContain(
    `9 files could not be turned into pages and were not indexed: ${names.join(', ')}`,
  );
  const locked = val(await computer.docs.list!('d1')).filter((doc) => doc.name.startsWith('Locked'));
  expect(locked).toHaveLength(9);
  for (const doc of locked) expect(doc.state?.read.kind).toBe('unreadable');
}, processTimeout);

it('retries an unchanged file after the converter recovers, including during a folder look', async () => {
  const { root, vdr } = room();
  const base = standInConverter().convert;
  let crashed = true;
  const convert = Object.assign(async (...args: Parameters<typeof base>) => {
    if (crashed && path.basename(args[0]) === 'Memo.doc') throw new Error('converter crashed');
    return base(...args);
  }, { id: base.id, sheets: base.sheets });
  put(vdr, '03 Financial/Memo.doc', 'an old Word memo');
  const computer = pc(root, 'office', undefined, { convert, index: true });
  const progress = await index(computer, vdr);
  expect(progress.log).toContain(
    '1 file could not be turned into pages and was not indexed: 03 Financial/Memo.doc',
  );
  crashed = false;
  expect(val(await computer.docs.freshen!('d1'))).toBe('running');
  await computer.docs.settled('d1');
  expect(val(await computer.docs.list!('d1')).map((doc) => doc.name)).toContain('Memo.doc');
  expect(val(await computer.docs.freshen!('d1'))).toBe('same');
}, processTimeout);

it('names a departed document and its last place without putting it back on the deal', async () => {
  const made = make();
  const deal = await emptyDeal(made);
  const { root, vdr } = room();
  const computer = pc(root, 'office');
  await index(computer, vdr);
  const docs = made.store.services.docs;
  docs.list = () => computer.docs.list!('d1');
  docs.places = (_deal, docId) => computer.docs.places('d1', docId);
  docs.drafts = (_deal, docId) => computer.docs.drafts('d1', docId);
  docs.cached = () => computer.docs.cached();
  const document = idOf(EYR);
  const input = GetDocument.input.parse({ deal, document });
  const before = val(await GetDocument.run(made.store, input));
  fs.unlinkSync(path.join(vdr, '02 Technical/Energy Yield Report.pdf'));
  await index(computer, vdr);
  const after = val(await GetDocument.run(made.store, input));
  expect(after.doc).toBe(before.doc);
  expect(after.places).toEqual(before.places.map((place) => ({ ...place, gone: true })));
  const listed = val(await ListDocuments.run(made.store, ListDocuments.input.parse({ deal })));
  expect(listed.total).toBe(4);
}, processTimeout);

it.each([false, true])('replays a restore after clock rollback and restart (invalid time: %s)', async (invalid) => {
  const { root, vdr } = room();
  const computer = pc(root, 'office');
  const name = '01 Legal/Credit Agreement.pdf';
  const document = idOf(FA);
  await index(computer, vdr);
  fs.unlinkSync(path.join(vdr, name));
  await index(computer, vdr);
  expect(computer.docs.goneRecords('d1').map((record) => record.docId)).toContain(document);
  if (invalid) {
    const damaged = { v: 1, pc: 'other', at: 'invalid time', docId: '', read: vdr };
    fs.writeFileSync(path.join(root, 'shared', 'docs-other-d1.jsonl'), JSON.stringify(damaged) + '\n');
  }
  later(-1 / 24);
  try {
    put(vdr, name, FA);
    await index(pc(root, 'office'), vdr);
    const reopened = pc(root, 'office');
    expect(val(await reopened.docs.list!('d1')).map((doc) => doc.docId)).toContain(document);
  } finally {
    later(1 / 24);
  }
}, processTimeout);

it.each([false, true])('repairs a torn word-index line on the next folder look (last line: %s)', async (lastLine) => {
  const { root, vdr } = room();
  const computer = pc(root, 'office', undefined, { index: true });
  await index(computer, vdr);
  const filename = path.join(root, 'local-office', 'words-office-d1-1.jsonl');
  const lines = fs.readFileSync(filename, 'utf8').trimEnd().split('\n');
  const docId = idOf(FA);
  const line = lines.find((entry) => entry.includes(docId))!;
  const torn = line.slice(0, Math.floor(line.length / 2));
  const damaged = lastLine
    ? lines.filter((entry) => entry !== line).join('\n') + '\n' + torn
    : lines.map((entry) => entry === line ? torn : entry).join('\n') + '\n';
  fs.writeFileSync(filename, damaged);
  fs.writeFileSync(path.join(root, 'shared', 'words-office-d1-1.jsonl'), damaged);
  const reopened = pc(root, 'office', undefined, { index: true });
  expect(reopened.words.has('d1', docId)).toBe(false);
  expect(val(await reopened.docs.freshen!('d1'))).toBe('running');
  await reopened.docs.settled('d1');
  expect(reopened.words.has('d1', docId)).toBe(true);
  expect(val(await reopened.docs.freshen!('d1'))).toBe('same');
}, processTimeout);

it('repairs a torn word-index entry for an attachment even on a deal with no linked folders', async () => {
  const { root } = room();
  const options = { index: true, folders: [] };
  const computer = pc(root, 'office', undefined, options);
  const attached = val(await computer.docs.attach('d1', { name: 'Credit Agreement.pdf', bytes: FA }));
  const filename = path.join(root, 'local-office', 'words-office-d1-1.jsonl');
  const line = fs.readFileSync(filename, 'utf8');
  const damaged = line.slice(0, Math.floor(line.length / 2));
  fs.writeFileSync(filename, damaged);
  fs.writeFileSync(path.join(root, 'shared', 'words-office-d1-1.jsonl'), damaged);
  const reopened = pc(root, 'office', undefined, options);
  expect(val(await reopened.docs.freshen!('d1'))).toBe('running');
  await reopened.docs.settled('d1');
  expect(reopened.words.has('d1', attached.docId)).toBe(true);
}, processTimeout);

it('names an empty file even if another folder has an unread file at the same relative path', async () => {
  const root = tmp();
  const empty = path.join(root, 'empty');
  const unread = path.join(root, 'unread');
  put(empty, 'Memo.pdf', '');
  const denied = put(unread, 'Memo.pdf', FA);
  const computer = pc(root, 'office', undefined, { folders: [empty, unread] });
  const open = fs.createReadStream;
  const spy = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
    if (file !== denied) return open(file, options);
    const stream = new PassThrough();
    setImmediate(() => stream.destroy(Object.assign(new Error('denied'), { code: 'EACCES' })));
    return stream as unknown as ReturnType<typeof open>;
  });
  try {
    val(await computer.docs.index('d1', [folder(empty), folder(unread)]));
    await computer.docs.settled('d1');
    expect(val(await computer.docs.poll('d1')).log).toEqual([
      'Indexed 0 files',
      '1 file is empty: Memo.pdf',
      '1 file could not be read: Memo.pdf',
    ]);
  } finally {
    spy.mockRestore();
  }
}, processTimeout);

it('reports a missing attachment after an indexing run on a deal with no linked folders', async () => {
  const { root } = room();
  const computer = pc(root, 'office', undefined, { folders: [] });
  const name = 'Credit Agreement.pdf';
  const attached = val(await computer.docs.attach('d1', { name, bytes: FA }));
  fs.unlinkSync(path.join(root, 'shared', 'attachments', 'd1', 'office', `${attached.docId}.pdf`));
  val(await computer.docs.index('d1', []));
  await computer.docs.settled('d1');
  expect(val(await computer.docs.poll('d1')).log).toContain(`1 file could not be read: ${name}`);
}, processTimeout);

it('retries an empty placeholder filled between the listing and hashing', async () => {
  const { root, vdr } = room();
  const placeholder = put(vdr, '02 Technical/Permit.pdf', '');
  const computer = pc(root, 'office');
  const open = fs.createReadStream;
  const spy = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
    if (file === placeholder) fs.writeFileSync(placeholder, FA);
    return open(file, options);
  });
  try {
    const progress = await index(computer, vdr);
    expect(progress).toMatchObject({ done: false, deferred: true });
    expect(progress.stopped).toBeUndefined();
    expect(progress.log).toEqual(['Indexed 5 files', '02 Technical/Permit.pdf: still changing, read at the next look']);
  } finally {
    spy.mockRestore();
  }
  expect(val(await computer.docs.freshen!('d1'))).toBe('running');
  await computer.docs.settled('d1');
  expect(val(await computer.docs.poll('d1'))).toMatchObject({ done: true, log: ['Indexed 6 files'] });
}, processTimeout);
