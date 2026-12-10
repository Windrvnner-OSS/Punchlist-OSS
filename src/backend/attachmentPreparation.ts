import path from 'node:path';
import { failedAs, fail, ok, type Result } from '../domain/result';
import type { CheckDelivery } from '../ports';
import type { WantedDoc } from './storeKeeper';
import type { DocLine, DocPlace, DocRecord } from './documents';
import type { DocumentMeaning } from './documentMeaning';
import { PDF } from './documentVerifiedReads';
import { fileProperties } from './fileProperties';
import type { AttachmentJob } from './journalAttachment';
import { stageVerifiedBytes } from './verifiedDocumentBytes';
import type { WordIndex } from './wordIndex';

type WordSink = Pick<WordIndex, 'add'>;

/** what reading a file gave; `stuck`: it did not turn into pages */
export interface FileRead {
  pages?: number;
  via?: string;
  tracked?: number;
  comments?: number;
  notes?: number;
  words?: string[];
  readError?: string;
  embedSheet?: (at?: string, strict?: boolean) => Promise<boolean>;
  stuck: boolean;
  textUnread: boolean;
}

type PageRead = (
  dealId: string, docId: string, name: string, at: string, read: FileRead, index: WordSink | undefined,
) => Promise<readonly string[] | undefined>;
type SheetRead = (at: string, dealId: string, docId: string, read: FileRead, index?: WordSink) => Promise<void>;

interface Options {
  root: string;
  installId: string;
  index?: WordSink;
  paged(name: string): boolean;
  readAttachmentPages: PageRead;
  setSheetWords: SheetRead;
  readSheetWords: SheetRead;
  fileReadingFields(record: Partial<DocRecord>): Partial<DocRecord>;
  load(docs: WantedDoc[]): Promise<Record<string, string>>;
  wantedAt(dealId: string, record: DocRecord, at: () => string): WantedDoc;
  save(dealId: string, record: DocRecord, bytes: Uint8Array, work: AttachmentJob): string;
  delivery(dealId: string): CheckDelivery | undefined;
  settled(dealId: string): Promise<void>;
  known(dealId: string, docId: string): DocRecord | undefined;
  matchingPlace(dealId: string, place: DocPlace, hash: string): string | null;
  meaning: DocumentMeaning;
}

class AttachmentPreparation {
  constructor(private readonly options: Options) {}

  /** #1739: An attachment the service refuses never becomes a deal document. */
  async save(
    dealId: string, doc: DocRecord, bytes: Uint8Array, requireReadable: boolean, reuse: WantedDoc[],
  ): Promise<Result<void>> {
    const { options } = this;
    const { paged, readAttachmentPages, readSheetWords, setSheetWords, fileReadingFields, wantedAt, meaning } = options;
    const { docId, name, rel } = doc;
    const at = path.join(options.root, rel);
    const { staged, remove } = await stageVerifiedBytes(path.dirname(at), at, bytes, options.installId);
    const writes: Parameters<WordSink['add']>[] = [];
    const index: WordSink | undefined = options.index && { add: (...args) => { writes.push(args); } };
    try {
      const read: FileRead = { stuck: false, textUnread: false };
      let units: readonly string[] | undefined;
      try {
        if (paged(name)) units = await readAttachmentPages(dealId, docId, name, staged, read, index);
        else if (requireReadable) await setSheetWords(staged, dealId, docId, read, index);
        else await readSheetWords(staged, dealId, docId, read, index);
      } catch (error) {
        const did = PDF.test(name) || !paged(name) ? 'opened' : 'converted to PDF';
        return failedAs('rejected', `${name} could not be ${did}, so it was not attached`, error);
      }
      if (reuse.length) return await this.load(reuse, name);
      const properties = await fileProperties(name, () => bytes);
      const record = { ...doc, ...fileReadingFields({ ...read, properties }) };
      const loaded = await this.load([wantedAt(dealId, record, () => staged)], name);
      if (!loaded.ok) return loaded;
      const saveId = options.save(dealId, record, bytes, async () => {
        for (const write of writes) options.index?.add(...write);
        await meaning.ingest(dealId, docId, units, true);
        await read.embedSheet?.(undefined, true);
      });
      await options.settled(dealId);
      const saved = options.known(dealId, docId);
      if (!saved || !options.matchingPlace(dealId, saved, doc.hash)) {
        const effect = options.delivery(dealId)?.saves.find(({ id }) => id === saveId);
        return fail({
          kind: 'rejected', reason: 'attachmentUnavailable', saveId,
          message: `Saved attachment could not be read: ${name}`, cause: effect?.cause,
        });
      }
      return ok(undefined);
    } finally {
      remove();
    }
  }

  async recover(dealId: string, line: DocLine, at: string, bytes: Buffer) {
    const { options } = this;
    const { paged, readAttachmentPages, setSheetWords, meaning } = options;
    const { docId, name } = line;
    if (!name) throw new Error('Saved attachment has no name');
    const read: FileRead = { stuck: false, textUnread: false };
    const { staged, remove } = await stageVerifiedBytes(path.dirname(at), at, bytes, options.installId);
    try {
      await meaning.attach(dealId, async () => {
        if (paged(name)) {
          const units = await readAttachmentPages(dealId, docId, name, staged, read, options.index);
          await meaning.ingest(dealId, docId, units, true);
        } else {
          await setSheetWords(staged, dealId, docId, read, options.index);
          await read.embedSheet?.(undefined, true);
        }
      });
    } finally {
      remove();
    }
  }

  async load(docs: WantedDoc[], name: string): Promise<Result<void>> {
    try {
      const loaded = await this.options.load(docs);
      if (docs.some(({ docId }) => !loaded[docId])) {
        return fail({ kind: 'failed', message: `${name} could not be loaded from this PC.` });
      }
      return ok(undefined);
    } catch (error) {
      return failedAs('failed', `${name} could not be loaded`, error);
    }
  }

}

export function attachmentPreparation(options: Options) {
  return new AttachmentPreparation(options);
}
