// @vitest-environment node
import { expect, it } from 'vitest';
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

it('gives nothing for a damaged file and never throws', () => {
  const zip = readZip(notesWithProperties());
  const metadata = zip.entries.find((entry) => entry.name === 'docProps/core.xml')!;
  metadata.data = new Uint8Array([255, 255, 255]);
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
