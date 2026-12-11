import { wordPart } from './fixtures/officeParts';
import { readZip, setPart, writeZip } from '../../src/backend/zipParts';
import { NOTES } from './docsKit';

export const parts = {
  'docProps/core.xml': '<?xml version="1.0"?><cp:coreProperties><dc:title>A &amp; B</dc:title></cp:coreProperties>',
  'docProps/app.xml': '<Properties><Application> Editor </Application><Pages>003</Pages></Properties>',
  'docProps/custom.xml': '<Properties><property name="Version"><vt:lpwstr>Final</vt:lpwstr></property></Properties>',
};

export function notesWithProperties(text = 'Facility terms') {
  const zip = readZip(NOTES);
  for (const [name, xml] of Object.entries(parts)) {
    zip.entries.push({ ...zip.entries[0], name });
    setPart(zip, name, xml);
  }
  const docPart = 'word/document.xml';
  setPart(zip, docPart, wordPart(`<w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>`));
  return writeZip(zip);
}

/** Keep the ZIP directory readable but truncate the custom property's Deflate stream. */
export function notesWithTruncatedProperties() {
  const zip = readZip(notesWithProperties());
  const metadata = zip.entries.find((entry) => entry.name === 'docProps/custom.xml')!;
  metadata.data = metadata.data.subarray(0, 1);
  metadata.size = metadata.data.length;
  return writeZip(zip);
}
