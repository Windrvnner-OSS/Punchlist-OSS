// @vitest-environment node
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { indexAll, pdf, pc, put, tmp, val } from './docsKit';
import { processTimeout } from '../deadlines';
import { fileProperties } from '../../src/backend/fileProperties';
import { readZip, writeZip } from '../../src/backend/zipParts';
import { type ErrorNote, installErrorNotes } from '../../src/ports/errorNotes';
import { notesWithProperties, parts } from './propertyKit';

const failure = vi.hoisted(() => ({ target: undefined as Uint8Array | undefined, destroy: false }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', async (original) => {
  const actual = await original<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>();
  return {
    ...actual,
    getDocument: (input: Parameters<typeof actual.getDocument>[0]) => {
      const task = actual.getDocument(input);
      const bytes = (input as { data?: Uint8Array }).data;
      if (!bytes || !failure.target || !Buffer.from(bytes).equals(failure.target)) return task;
      return {
        promise: task.promise.then((doc) => {
          if (failure.destroy) {
            const destroy = doc.destroy.bind(doc);
            doc.destroy = async () => {
              await destroy();
              throw new Error('Metadata worker failed to shut down');
            };
          }
          const getMetadata = doc.getMetadata.bind(doc);
          doc.getMetadata = async () => {
            if (!failure.target) return getMetadata();
            failure.target = undefined;
            throw new Error('Metadata worker rejected its request');
          };
          return doc;
        }),
      };
    },
  };
});

it('retries failed PDF properties on the next look at 500 unchanged documents', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const target = pdf('The target agreement');
  put(vdr, 'Agreement.pdf', target);
  for (let index = 1; index < 500; index++) put(vdr, `Document ${index}.pdf`, pdf(`Document ${index}`));
  const office = pc(root, 'office');
  const records = () => office.docs.records('d1');
  const properties = () => records().find(({ name }) => name === 'Agreement.pdf')?.properties;
  try {
    failure.target = target;
    await indexAll(office, vdr);
    expect(records()).toHaveLength(500);
    expect(properties()).toBeUndefined();
    expect(records().filter((record) => record.properties?.PDFFormatVersion === '1.4')).toHaveLength(499);
    expect(val(await office.docs.freshen!('d1'))).not.toBe('same');
    await office.docs.settled('d1');
    expect(properties()).toMatchObject({ PDFFormatVersion: '1.4' });
    expect(val(await office.docs.freshen!('d1'))).toBe('same');
  } finally {
    failure.target = undefined;
  }
}, Math.max(processTimeout, 120_000));

it('retries truncated Office properties without saving a partial map', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const zip = readZip(notesWithProperties());
  const core = zip.entries.find(({ name }) => name === 'docProps/core.xml')!;
  core.data = core.data.subarray(0, -6);
  core.size = core.data.length;
  put(vdr, 'Agreement.docx', writeZip(zip));
  const office = pc(root, 'office');
  await indexAll(office, vdr);
  const properties = () => office.docs.records('d1').find(({ name }) => name === 'Agreement.docx')?.properties;
  expect(properties()).toBeUndefined();
  expect(val(await office.docs.freshen!('d1'))).toBe('running');
  await office.docs.settled('d1');
  expect(properties()).toBeUndefined();

  put(vdr, 'Agreement.docx', notesWithProperties());
  expect(val(await office.docs.freshen!('d1'))).toBe('running');
  await office.docs.settled('d1');
  expect(properties()).toEqual(parts);
  expect(val(await office.docs.freshen!('d1'))).toBe('same');
});

it('keeps both errors when PDF metadata reading and cleanup fail', async () => {
  const bytes = pdf('Facility agreement');
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    failure.target = bytes;
    failure.destroy = true;
    expect(await fileProperties('Agreement.pdf', () => bytes)).toBeUndefined();
    expect(notes).toEqual([{
      what: 'reading the properties of Agreement.pdf',
      text: 'Could not close the PDF reader after a metadata failure: ' +
        'Metadata worker rejected its request | Metadata worker failed to shut down',
    }]);
    failure.destroy = false;
    expect(await fileProperties('Agreement.pdf', () => bytes)).toMatchObject({ PDFFormatVersion: '1.4' });
  } finally {
    failure.target = undefined;
    failure.destroy = false;
    installErrorNotes(undefined);
  }
});
