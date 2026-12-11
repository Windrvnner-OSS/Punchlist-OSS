// @vitest-environment node
import zlib from 'node:zlib';
import { readZip, writeZip } from '../../src/backend/zipParts';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { FA, indexAll, pc, put, tmp, val } from './docsKit';
import { notesWithProperties, parts as officeProperties } from './propertyKit';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

function interruptPropertyDecode() {
  const inflate = zlib.inflateRawSync;
  return vi.spyOn(zlib, 'inflateRawSync').mockImplementation((compressed, options) => {
    const output = inflate(compressed, options);
    if (output.toString() === officeProperties['docProps/core.xml']) {
      throw Object.assign(new Error('Property decode interrupted'), { code: 'Z_BUF_ERROR' });
    }
    return output;
  });
}

it('retries a failed property decode on an unchanged listing (#1800)', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const name = 'Terms.docx';
  put(vdr, name, notesWithProperties());
  put(vdr, 'Credit Agreement.pdf', FA);
  put(vdr, 'Empty.xlsx', '');
  const partial = interruptPropertyDecode();
  const pcHere = pc(root, 'office');
  const record = () => pcHere.docs.records('d1').find((doc) => doc.name === name);
  const failures: ErrorNote[] = [];
  installErrorNotes((note) => failures.push(note));
  try {
    expect((await indexAll(pcHere, vdr)).log).toContainEqual('1 file is empty: Empty.xlsx');
    expect(record()?.properties).toBeUndefined();
    expect(failures).toContainEqual({ what: `reading the properties of ${name}`, text: 'Property decode interrupted' });
    expect(failures.some(({ what }) => what.includes('Empty.xlsx'))).toBe(false);
  } finally {
    installErrorNotes(undefined);
    partial.mockRestore();
  }
  expect(val(await pcHere.docs.freshen!('d1'))).toBe('running');
  await pcHere.docs.settled('d1');
  expect(record()?.properties).toEqual(officeProperties);
  expect(val(await pcHere.docs.freshen!('d1'))).toBe('same');
});

it('retries a direct attachment’s missing metadata without asking for a new upload', async () => {
  const root = tmp();
  const pcHere = pc(root, 'office');
  const name = 'Terms.docx';
  const bytes = notesWithProperties();
  const partial = interruptPropertyDecode();
  const record = () => pcHere.docs.records('d1').find((doc) => doc.name === name);
  try {
    expect(await pcHere.docs.attach('d1', { name, bytes })).toMatchObject({ ok: true });
    expect(record()?.properties).toBeUndefined();
  } finally {
    partial.mockRestore();
  }
  expect(val(await pcHere.docs.freshen!('d1'))).toBe('running');
  await pcHere.docs.settled('d1');
  expect(record()?.properties).toEqual(officeProperties);
});

it('retries an unchanged unsupported property member without duplicating observations', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const name = 'Terms.docx';
  const zip = readZip(notesWithProperties());
  zip.entries.find((entry) => entry.name === 'docProps/custom.xml')!.method = 99;
  put(vdr, name, writeZip(zip));
  const office = pc(root, 'office');
  const journal = () => office.shared.read('docs-office-d1.jsonl');
  const failures: ErrorNote[] = [];
  const what = `reading the properties of ${name}`;
  installErrorNotes((note) => failures.push(note));
  try {
    await indexAll(office, vdr);
    const before = journal();
    expect(before).toContain(name);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(val(await office.docs.freshen!('d1'))).toBe('running');
      await office.docs.settled('d1');
    }
    const diagnostic = { what, text: 'Unsupported ZIP method 99 for member docProps/custom.xml' };
    expect(failures.filter((note) => note.what === what)).toEqual(Array(4).fill(diagnostic));
    expect(journal()).toBe(before);
  } finally {
    installErrorNotes(undefined);
  }
});
