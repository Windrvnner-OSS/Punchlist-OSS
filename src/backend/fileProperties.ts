import { pdfMetadata } from './convert';
import { UnsupportedZipMethod } from './officeZipMember';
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
    const content = partText(parts, part);
    if (content !== null) properties[part] = content;
  }
  return properties;
}

type PdfMetadata = { info: object; metadata: { getRaw(): string } | null };

export function propertiesOfPdf(meta: PdfMetadata): FileProperties {
  const properties = Object.fromEntries(Object.entries(meta.info).map(([key, value]) =>
    [key, typeof value === 'string' ? value : JSON.stringify(value)]));
  const xmp = meta.metadata?.getRaw();
  if (xmp !== undefined) properties.XMP = xmp;
  return properties;
}

export const supportsFileProperties = (name: string): boolean => OFFICE.test(name) || PDF.test(name);

/** #1800: A file may have text but still need its original metadata read again. */
export function needsFileProperties(name: string, properties?: FileProperties): boolean {
  return properties === undefined && supportsFileProperties(name);
}

/** Retry read failures and ambiguous decode failures without saving partial properties (#1800). */
export async function fileProperties(
  name: string, bytes: () => Uint8Array | Promise<Uint8Array>,
): Promise<FileProperties | undefined> {
  if (!supportsFileProperties(name)) return undefined;
  let content: Uint8Array;
  try {
    content = await bytes();
  } catch (error) {
    noted(error, `reading the original bytes of ${name} for its properties`);
    return undefined;
  }
  if (content.length === 0) return {};
  try {
    if (OFFICE.test(name)) return propertiesOfOffice(readZip(content));
    return propertiesOfPdf(await pdfMetadata(content));
  } catch (error) {
    noted(error, `reading the properties of ${name}`);
    // #1800: More bytes cannot make a declared compression method supported.
    return error instanceof UnsupportedZipMethod ? {} : undefined;
  }
}
