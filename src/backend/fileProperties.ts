import { pdfMetadata } from './convert';
import { partText, readZip, ZipInputError, type ZipPackage } from './zipParts';
import { UnzipTooLarge, UnsupportedZipMethod } from './officeZipMember';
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
      // A complete raw inflate call cannot recover from malformed or truncated input (#1800).
      const code = (error as { code?: string } | null)?.code;
      const inputDefect = error instanceof UnzipTooLarge || error instanceof UnsupportedZipMethod;
      if (!inputDefect && code !== 'Z_DATA_ERROR' && code !== 'Z_BUF_ERROR') throw error;
      noted(error, 'reading a damaged property part');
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

/** Retry failed reads. Empty files and confirmed input defects settle without properties (#1800). */
export async function fileProperties(name: string, bytes: () => Uint8Array): Promise<FileProperties | undefined> {
  if (!supportsFileProperties(name)) return undefined;
  let content: Uint8Array;
  try {
    content = bytes();
  } catch (error) {
    noted(error, 'reading a document for its properties');
    return undefined;
  }
  if (content.length === 0) return {};
  try {
    if (OFFICE.test(name)) return propertiesOfOffice(readZip(content));
    const metadata = await pdfMetadata(content);
    return metadata === undefined ? undefined : propertiesOfPdf(metadata);
  } catch (error) {
    noted(error, 'reading the properties');
    return error instanceof ZipInputError ? {} : undefined;
  }
}
