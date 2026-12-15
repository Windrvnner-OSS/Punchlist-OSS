import fs from 'node:fs';
import os from 'node:os';
import { isKind, chained } from '../domain/errors';
import { isSheetName } from '../domain/sheets';
import type { Converter } from './convert';
import type { DocRecord } from './documents';
import { MissingSourceRead } from './presence';
import type { SendOutcome, WantedDoc } from './storeKeeper';
import { readIndexedBytes, stageVerifiedBytes } from './verifiedDocumentBytes';

export const PDF = /\.pdf$/i;
/** shown and sent as pages: everything that is not a spreadsheet */
export const paged = (name: string) => !isSheetName(name);
export const pdfName = (name: string) => (PDF.test(name) ? name : `${name}.pdf`);

interface VerifiedReads {
  converter?: Converter;
  forget(at: string): void;
  pdfOf(dealId: string, doc: DocRecord, at: string): Promise<string>;
  discard(docId: string): void;
  noteSend(dealId: string, docId: string, outcome: SendOutcome): void;
}

function missingLocalRead(name: string, error: unknown): MissingSourceRead {
  return new MissingSourceRead(name, chained('Reading indexed bytes', error));
}

async function readSourceBytes(at: string, doc: DocRecord, upload: boolean) {
  try {
    return await readIndexedBytes(at, doc);
  } catch (error) {
    if (upload && isKind(error, 'ENOENT', 'ENOTDIR')) {
      throw missingLocalRead(doc.name, error);
    }
    throw error;
  }
}

export function documentVerifiedReads({ converter, forget, pdfOf, discard, noteSend }: VerifiedReads) {
  function checkConverter(doc: { name: string; via?: string }): void {
    if (!paged(doc.name) || PDF.test(doc.name) || doc.via === undefined || !converter) return;
    if (doc.via !== converter.id) {
      throw new Error(
        `${doc.name} was indexed with a different converter (${doc.via}) than this PC has (${converter.id})`,
      );
    }
  }

  async function verifiedBytes(doc: DocRecord, at: string, upload = false): Promise<Buffer> {
    const bytes = await readSourceBytes(at, doc, upload);
    if (bytes.ok) return bytes.value;
    forget(at);
    throw Object.assign(chained('Reading indexed bytes', bytes.error), { kind: bytes.error.kind });
  }

  /** Converters receive a snapshot of exactly the bytes that match the indexed id (#1766). */
  async function withVerifiedFile<T>(
    doc: DocRecord, at: string, read: (file: string) => Promise<T>, upload = false,
  ): Promise<T> {
    const snapshot = await stageVerifiedBytes(os.tmpdir(), at, await verifiedBytes(doc, at, upload));
    try {
      return await read(snapshot.staged);
    } finally {
      snapshot.remove();
    }
  }

  /** A file sent as the PDF it converts to has no size of its own to judge (limits.fileMB). */
  const fileSize = (name: string, size: number) => (!paged(name) || PDF.test(name) ? { size } : {});

  function wantedAt(dealId: string, doc: DocRecord, placeNow: () => string | undefined): WantedDoc {
    const { docId, name } = doc;
    return {
      docId, name: paged(name) ? pdfName(name) : name, ...fileSize(name, doc.size),
      source: { from: { dealId }, docId },
      check: () => checkConverter(doc),
      sent: (outcome) => noteSend(dealId, docId, outcome),
      async read() {
        const at = placeNow();
        if (!at) throw new MissingSourceRead(name);
        if (!paged(name) || PDF.test(name)) return verifiedBytes(doc, at, true);
        return withVerifiedFile(doc, at, async (file) => {
          try {
            return fs.readFileSync(await pdfOf(dealId, doc, file));
          } finally {
            discard(docId);
          }
        }, true);
      },
    };
  }

  return { checkConverter, verifiedBytes, withVerifiedFile, wantedAt };
}
