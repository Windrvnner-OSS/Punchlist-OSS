// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, it, vi } from 'vitest';
import { clock, folder, idOf, pc, put, tmp, val } from './docsKit';
import * as metadata from '../../src/backend/fileProperties';
import { notesWithProperties, parts } from './propertyKit';
import { processTimeout } from '../deadlines';

const first = 'Finance/Facility 0/Facility agreement v1.docx';
const copy = 'Copies/Facility agreement v1.docx';
const root = tmp();
const vdr = path.join(root, 'vdr');
const room = pc(root, 'office');
const bytes = notesWithProperties('The borrower may prepay the facility.');
const id = idOf(bytes);
const index = async () => {
  val(await room.docs.index('d1', [folder(vdr)]));
  await room.docs.settled('d1');
};
const agreement = () => room.docs.records('d1').find((record) => record.docId === id);

beforeAll(async () => {
  put(vdr, first, bytes);
  put(vdr, copy, bytes);
  fs.utimesSync(path.join(vdr, copy), 0, 0);
  for (let item = 0; item < 1_999; item++) {
    const contract = notesWithProperties(`Terms for the facility covering property ${item}.`);
    const name = `Finance/Facility ${item % 120}/Agreement schedule ${item}.docx`;
    put(vdr, name, contract);
  }
  await index();
}, processTimeout);

it('keeps the created and modified time of each place', () => {
  const document = agreement()!;
  const places = [document, ...(document.copies ?? [])];
  for (const rel of [first, copy]) {
    const stat = fs.statSync(path.join(vdr, rel));
    const place = places.find((entry) => entry.rel === rel);
    expect(place?.times?.office).toEqual({
      created: stat.birthtimeMs, ...(stat.mtimeMs ? { modified: stat.mtimeMs } : {}),
    });
  }
  expect(document.properties).toEqual(parts);
  const modified = 1_800_000_000_000;
  const homeLine = {
    v: 1, pc: 'home', at: clock(), docId: id, folder: vdr, rel: document.rel, name: document.name,
    modified,
  };
  room.shared.append('docs-home-d1.jsonl', JSON.stringify(homeLine) + '\n');
  const fromBoth = pc(root, 'home').docs.records('d1').find((record) => record.docId === id);
  expect(fromBoth?.times?.office).toEqual(document.times?.office);
  expect(fromBoth?.times?.home).toEqual({ modified });
});

it('never stores a time of 0', () => {
  const document = agreement()!;
  const places = [document, ...(document.copies ?? [])];
  expect(places.find((place) => place.rel === copy)?.times?.office).not.toHaveProperty('modified');
});

it('keeps the properties of an attached file', async () => {
  const attached = notesWithProperties('Attached debt covenants.');
  const { docId } = val(await room.docs.attach('d1', { name: 'Debt covenants.docx', bytes: attached }));
  const record = room.docs.records('d1').find((entry) => entry.docId === docId)!;
  expect(record.properties).toEqual(parts);
  expect(record.times).toBeUndefined();
});

it('carries all of them when a document is copied between deals', async () => {
  const attached = notesWithProperties('Attached auditor confirmation.');
  const { docId } = val(await room.docs.attach('d1', { name: 'Auditor confirmation.docx', bytes: attached }));
  val(await room.docs.carryAttached!('d1', 'recovered'));
  const record = room.docs.records('recovered').find((entry) => entry.docId === docId)!;
  expect(record.properties).toEqual(parts);
  expect(record.times).toBeUndefined();
});

it('reads each file once, when it is new or changed, at 2,000 files', async () => {
  expect(room.docs.records('d1').filter((record) => record.folder !== '@attachments')).toHaveLength(2_000);
  const reads = vi.spyOn(fs, 'createReadStream');
  const properties = vi.spyOn(metadata, 'fileProperties');
  try {
    await index();
    expect(reads).not.toHaveBeenCalled();
    expect(properties).not.toHaveBeenCalled();
    const changed = notesWithProperties('The borrower amended the prepayment clause.');
    put(vdr, first, changed);
    await index();
    expect(reads.mock.calls.map(([file]) => file)).toEqual([path.join(vdr, first)]);
    expect(properties).toHaveBeenCalledTimes(1);
    expect(room.docs.records('d1').find((record) => record.docId === idOf(changed))?.properties).toEqual(parts);
  } finally {
    reads.mockRestore();
    properties.mockRestore();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
