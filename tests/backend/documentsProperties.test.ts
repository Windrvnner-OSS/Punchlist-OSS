// @vitest-environment node
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DocLine } from '../../src/backend/documents';
import * as metadata from '../../src/backend/fileProperties';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { readZip, writeZip } from '../../src/backend/zipParts';
import { idOf, indexAll, pc, put, tmp, val } from './docsKit';
import { notesWithProperties, parts } from './propertyKit';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

function encryptedOfficePackage() {
  const zip = readZip(notesWithProperties());
  zip.entries[0].flags |= 1;
  return writeZip(zip);
}

it.each([
  { name: 'Locked.docx', bytes: encryptedOfficePackage(), error: 'the file is encrypted' },
  { name: 'Broken.pdf', bytes: Buffer.from('%PDF-1.4 invalid'), error: 'Invalid PDF structure.' },
])('settles unreadable properties once for unchanged $name (#1800)', async ({ name, bytes, error }) => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  put(vdr, name, bytes);
  const office = pc(root, 'office');
  // A corrupt PDF is hidden from the document list until its pages can be read.
  const saved = () => (office.shared.read('docs-office-d1.jsonl') ?? '').split('\n')
    .filter(Boolean).reverse().map((line) => JSON.parse(line) as DocLine)
    .find((line) => line.name === name);
  const notes: ErrorNote[] = [];
  const what = `reading the properties of ${name}`;
  installErrorNotes((note) => notes.push(note));
  try {
    await indexAll(office, vdr);
    const first = saved();
    // Page reads can still retry independently. Force another scan if the listing needs none.
    if (val(await office.docs.freshen!('d1')) === 'running') await office.docs.settled('d1');
    else await indexAll(office, vdr);
    expect(notes.filter((note) => note.what === what)).toEqual([{ what, text: error }]);
    expect(first?.properties).toEqual({});
    expect(saved()?.properties).toEqual({});
  } finally {
    installErrorNotes(undefined);
  }
});

it.each(['room file', 'attachment'])('retries a failed metadata byte read for a %s', async (source) => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const name = 'Terms.docx';
  const bytes = notesWithProperties();
  const office = pc(root, 'office');
  const properties = () => office.docs.records('d1').find((doc) => doc.name === name)?.properties;
  const readProperties = metadata.fileProperties;
  const blocked = vi.spyOn(metadata, 'fileProperties').mockImplementationOnce((file) =>
    readProperties(file, async () => { throw new Error('Sharing violation'); }));
  try {
    if (source === 'attachment') {
      expect(await office.docs.attach('d1', { name, bytes })).toMatchObject({ ok: true });
    } else {
      put(vdr, name, bytes);
      await indexAll(office, vdr);
    }
    expect(properties()).toBeUndefined();
  } finally {
    blocked.mockRestore();
  }
  expect(val(await office.docs.freshen!('d1'))).toBe('running');
  await office.docs.settled('d1');
  expect(properties()).toEqual(parts);
}, processTimeout);

it('does not retry an attachment after its properties settle empty', async () => {
  const root = tmp();
  const office = pc(root, 'office');
  const name = 'Terms.docx';
  const { docId } = val(await office.docs.attach('d1', { name, bytes: encryptedOfficePackage() }));
  expect(office.docs.records('d1').find((doc) => doc.docId === docId)?.properties).toEqual({});
  expect(val(await office.docs.freshen!('d1'))).toBe('unknown');
}, processTimeout);

it('does not settle properties for a different file that replaced the listed bytes', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const name = 'Terms.docx';
  const bytes = notesWithProperties();
  const original = put(vdr, name, bytes);
  const office = pc(root, 'office');
  const readProperties = metadata.fileProperties;
  const replace = vi.spyOn(metadata, 'fileProperties')
    .mockImplementationOnce((file) => readProperties(file, () => { throw new Error('Sharing violation'); }))
    .mockImplementationOnce((file, read) => {
      fs.writeFileSync(original, encryptedOfficePackage());
      return readProperties(file, read);
    });
  try {
    await indexAll(office, vdr);
    expect(val(await office.docs.freshen!('d1'))).toBe('running');
    await office.docs.settled('d1');
    const record = office.docs.records('d1').find((doc) => doc.docId === idOf(bytes));
    expect(record?.docId).toBe(idOf(bytes));
    expect(record?.properties).toBeUndefined();
  } finally {
    replace.mockRestore();
  }
}, processTimeout);

it('does not queue metadata work for an attachment with different bytes at its saved path', async () => {
  const root = tmp();
  const office = pc(root, 'office');
  const name = 'Terms.docx';
  const readProperties = metadata.fileProperties;
  const blocked = vi.spyOn(metadata, 'fileProperties').mockImplementationOnce((file) =>
    readProperties(file, () => { throw new Error('Sharing violation'); }));
  try {
    const { docId } = val(await office.docs.attach('d1', { name, bytes: notesWithProperties() }));
    const record = office.docs.records('d1').find((doc) => doc.docId === docId)!;
    expect(record.properties).toBeUndefined();
    fs.writeFileSync(path.join(root, 'shared', 'attachments', record.rel), encryptedOfficePackage());
    expect(val(await office.docs.freshen!('d1'))).toBe('unknown');
  } finally {
    blocked.mockRestore();
    await office.docs.settled('d1');
  }
}, processTimeout);
