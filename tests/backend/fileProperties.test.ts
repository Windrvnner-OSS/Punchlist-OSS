// @vitest-environment node
import zlib from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { fileProperties, propertiesOfOffice, propertiesOfPdf } from '../../src/backend/fileProperties';
import { readZip } from '../../src/backend/zipParts';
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

it.each(['malformed', 'truncated'])('settles a %s deflate stream without dropping other properties', (kind) => {
  const zip = readZip(notesWithProperties());
  const metadata = zip.entries.find((entry) => entry.name === 'docProps/core.xml')!;
  metadata.data = kind === 'malformed' ? new Uint8Array([255, 255, 255]) : metadata.data.subarray(0, 1);
  expect(propertiesOfOffice(zip)).toEqual({
    'docProps/app.xml': parts['docProps/app.xml'],
    'docProps/custom.xml': parts['docProps/custom.xml'],
  });
  expect(propertiesOfPdf(null)).toEqual({});
});

it('leaves a failed file read available for retry', async () => {
  const locked = () => { throw new Error('File is still being copied'); };
  expect(await fileProperties('Agreement.docx', locked)).toBeUndefined();
  expect(await fileProperties('Agreement.docx', notesWithProperties)).toEqual(parts);
});

it('returns no properties from a damaged Office package or PDF', async () => {
  const bytes = () => new Uint8Array([255, 255, 255]);
  expect(await fileProperties('Agreement.docx', bytes)).toEqual({});
  expect(await fileProperties('Agreement.pdf', bytes)).toEqual({});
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

it('settles an over-budget property part without dropping the other parts', async () => {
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

it('settles an unsupported property member without dropping the other parts', () => {
  const zip = readZip(notesWithProperties());
  zip.entries.find((entry) => entry.name === 'docProps/core.xml')!.method = 99;
  expect(propertiesOfOffice(zip)).toEqual({
    'docProps/app.xml': parts['docProps/app.xml'],
    'docProps/custom.xml': parts['docProps/custom.xml'],
  });
});
