// @vitest-environment node
import zlib from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { fileProperties, propertiesOfOffice, propertiesOfPdf } from '../../src/backend/fileProperties';
import { readZip } from '../../src/backend/zipParts';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { notesWithProperties, parts } from './propertyKit';

it('keeps every Office property part as raw strings', () => {
  expect(propertiesOfOffice(readZip(notesWithProperties()))).toEqual(parts);
});

it('keeps every PDF Info field and the XMP string as raw strings', () => {
  const raw = '<x:xmpmeta>  <title>Facility</title>  </x:xmpmeta>';
  const info = { Title: ' A & B ', CreationDate: "D:20260304123700+02'00'", Custom: { Draft: 'Execution Version' } };
  const properties = propertiesOfPdf({ info, metadata: { getRaw: () => raw } });
  expect(properties).toEqual({
    Title: info.Title, CreationDate: info.CreationDate, Custom: JSON.stringify(info.Custom), XMP: raw,
  });
});

it.each(['malformed', 'truncated'])('keeps other properties when a deflate stream is %s', (kind) => {
  const zip = readZip(notesWithProperties());
  const metadata = zip.entries.find((entry) => entry.name === 'docProps/core.xml')!;
  metadata.data = kind === 'malformed' ? new Uint8Array([255, 255, 255]) : metadata.data.subarray(0, 1);
  expect(propertiesOfOffice(zip)).toEqual({
    'docProps/app.xml': parts['docProps/app.xml'],
    'docProps/custom.xml': parts['docProps/custom.xml'],
  });
});

it('logs a failed byte read and leaves it available for retry', async () => {
  const notes: ErrorNote[] = [];
  const locked = async () => { throw new Error('File is busy', { cause: new Error('Network read failed') }); };
  installErrorNotes((note) => notes.push(note));
  try {
    expect(await fileProperties('Agreement.docx', locked)).toBeUndefined();
    expect(notes).toEqual([{
      what: 'reading the original bytes of Agreement.docx for its properties',
      text: 'File is busy: Network read failed',
    }]);
    expect(await fileProperties('Agreement.docx', notesWithProperties)).toEqual(parts);
  } finally {
    installErrorNotes(undefined);
  }
});

it('treats absent PDF metadata as no properties', () => {
  expect(propertiesOfPdf(null)).toEqual({});
});

it('settles a partial Office property map when an inflater runs out of memory', async () => {
  const inflate = zlib.inflateRawSync;
  const spy = vi.spyOn(zlib, 'inflateRawSync')
    .mockImplementationOnce((...args) => inflate(...args))
    .mockImplementationOnce(() => {
      throw Object.assign(new Error('Inflater allocation failed'), { code: 'Z_MEM_ERROR' });
    });
  try {
    expect(await fileProperties('Agreement.docx', notesWithProperties)).toEqual({
      'docProps/core.xml': parts['docProps/core.xml'],
      'docProps/custom.xml': parts['docProps/custom.xml'],
    });
  } finally {
    spy.mockRestore();
  }
});

it.each(['Empty.pdf', 'Empty.xlsx'])('settles properties for the zero-byte file %s', async (name) => {
  expect(await fileProperties(name, () => new Uint8Array())).toEqual({});
});

it('keeps other properties when a property part exceeds the unpacking limit', async () => {
  const inflate = vi.spyOn(zlib, 'inflateRawSync').mockImplementationOnce(() => {
    throw Object.assign(new RangeError('Unpacked data exceeds maxOutputLength'), { code: 'ERR_BUFFER_TOO_LARGE' });
  });
  try {
    expect(await fileProperties('Agreement.docx', notesWithProperties)).toEqual({
      'docProps/app.xml': parts['docProps/app.xml'],
      'docProps/custom.xml': parts['docProps/custom.xml'],
    });
  } finally {
    inflate.mockRestore();
  }
});
