import { pdfMetadata } from './convert';
import { partText, readZip, type ZipPackage } from './zipParts';
import { noted } from '../ports/errorNotes';

export type FileProperties = Record<string, string>;

const OFFICE_PARTS = ['docProps/core.xml', 'docProps/app.xml', 'docProps/custom.xml'];
const OFFICE = /\.(docx|docm|pptx|pptm|xlsx|xlsm|xlsb)$/i;
const PDF = /\.pdf$/i;

/** Keep each Office property part as it was written, including nested and custom values (#1800). */
export function propertiesOfOffice(parts: ZipPackage): FileProperties {
  const properties: FileProperties = {};
  for (const part of OFFICE_PARTS) {
    try {
      const content = partText(parts, part);
      if (content !== null) properties[part] = content;
    } catch (error) {
      noted(error, 'reading a property part');
      // An unreadable property part leaves the others available.
    }
  }
  return properties;
}

type PdfMetadata = { info: object; metadata: { getRaw(): string } | null };

export function propertiesOfPdf(meta: PdfMetadata | null): FileProperties {
  if (!meta) return {};
  const properties = Object.fromEntries(Object.entries(meta.info).map(([key, value]) =>
    [key, typeof value === 'string' ? value : JSON.stringify(value)]));
  const xmp = meta.metadata?.getRaw();
  if (xmp !== undefined) properties.XMP = xmp;
  return properties;
}

export const supportsFileProperties = (name: string): boolean => OFFICE.test(name) || PDF.test(name);

/**
 * A failed read of the bytes can be retried. Bytes that cannot be decoded carry no properties
 * and are not read again while unchanged (#1800).
 */
export async function fileProperties(name: string, bytes: () => Uint8Array): Promise<FileProperties | undefined> {
  if (!supportsFileProperties(name)) return undefined;
  let content: Uint8Array;
  try {
    content = bytes();
  } catch (error) {
    noted(error, 'reading a document for its properties');
    return undefined;
  }
  try {
    return OFFICE.test(name) ? propertiesOfOffice(readZip(content)) : propertiesOfPdf(await pdfMetadata(content));
  } catch (error) {
    noted(error, 'reading the properties');
    return {};
  }
}
