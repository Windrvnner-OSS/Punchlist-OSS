// @vitest-environment node
import zlib from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { fileProperties, propertiesOfOffice, propertiesOfPdf } from '../../src/backend/fileProperties';
import { readZip } from '../../src/backend/zipParts';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { notesWithProperties, parts, notesWithTruncatedProperties } from './propertyKit';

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

it.each(['malformed', 'truncated'])('refuses a partial property map when a deflate stream is %s', (kind) => {
  const zip = readZip(notesWithProperties());
  const metadata = zip.entries.find((entry) => entry.name === 'docProps/core.xml')!;
  metadata.data = kind === 'malformed' ? new Uint8Array([255, 255, 255]) : metadata.data.subarray(0, 1);
  expect(() => propertiesOfOffice(zip)).toThrow();
});

it('leaves a failed file read available for retry', async () => {
  const locked = () => { throw new Error('File is still being copied'); };
  expect(await fileProperties('Agreement.docx', locked)).toBeUndefined();
  expect(await fileProperties('Agreement.docx', notesWithProperties)).toEqual(parts);
});

it.each(['Agreement.docx', 'Agreement.pdf'])('retries a damaged %s', async (name) => {
  const bytes = () => new Uint8Array([255, 255, 255]);
  expect(await fileProperties(name, bytes)).toBeUndefined();
});

it('does not cache a partial Office property map when an inflater runs out of memory', async () => {
  const bytes = notesWithProperties();
  const inflate = zlib.inflateRawSync;
  const spy = vi.spyOn(zlib, 'inflateRawSync')
    .mockImplementationOnce((...args) => inflate(...args))
    .mockImplementationOnce(() => {
      throw Object.assign(new Error('Inflater allocation failed'), { code: 'Z_MEM_ERROR' });
    });
  try {
    expect(await fileProperties('Agreement.docx', () => bytes)).toBeUndefined();
    expect(await fileProperties('Agreement.docx', () => bytes)).toEqual(parts);
  } finally {
    spy.mockRestore();
  }
});

it.each(['Empty.pdf', 'Empty.xlsx'])('settles properties for the zero-byte file %s', async (name) => {
  expect(await fileProperties(name, () => new Uint8Array())).toEqual({});
});

it('does not cache a partial map when a property part exceeds the unpacking limit', async () => {
  const inflate = vi.spyOn(zlib, 'inflateRawSync').mockImplementationOnce(() => {
    throw Object.assign(new RangeError('Unpacked data exceeds maxOutputLength'), { code: 'ERR_BUFFER_TOO_LARGE' });
  });
  try {
    expect(await fileProperties('Agreement.docx', notesWithProperties)).toBeUndefined();
    expect(await fileProperties('Agreement.docx', notesWithProperties)).toEqual(parts);
  } finally {
    inflate.mockRestore();
  }
});

it('leaves a truncated property stream retryable and logs each failed attempt', async () => {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const failedBytes = notesWithTruncatedProperties();
    const diagnostic = {
      what: 'reading the properties of Agreement.docx',
      text: 'unexpected end of file',
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await fileProperties('Agreement.docx', () => failedBytes)).toBeUndefined();
    }
    expect(notes).toEqual([diagnostic, diagnostic]);
    expect(await fileProperties('Agreement.docx', notesWithProperties)).toEqual(parts);
  } finally {
    installErrorNotes(undefined);
  }
});
