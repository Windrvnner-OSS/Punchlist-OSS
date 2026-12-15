/** Read a stored file's source again from disk (#411). A source that changed or is gone is a `MissingSourceRead`. */
import fs from 'node:fs';
import { docIdFor } from '../domain/documentId';
import { sha256 } from '../domain/sha256';
import { resultError } from '../domain/result';
import type { AiOptions } from './ai';
import { MissingSourceRead } from './presence';
import type { ModelService } from './service';
import type { SourceRecord } from './sourceRecord';
import type { WantedDoc } from './storeKeeper';
import { wantedSection, wantedWorkbook } from './modelSourceLoading';
import { workbookPageText } from './modelDocuments';
import type { WorkbookPage } from './modelWorkbook';

type RereadDocs = Pick<AiOptions['docs'], 'wanted'> & Pick<Required<AiOptions['docs']>, 'wantedPreview'>;

async function baseDoc(docs: RereadDocs, { from, docId }: SourceRecord): Promise<WantedDoc> {
  if ('dealId' in from) {
    const [doc] = await docs.wanted(from.dealId, [docId], 'model');
    if (!doc) throw new MissingSourceRead(docId);
    // the place is confirmed on this PC before the bytes are read, as a first read does
    const missing = (await doc.confirm?.([docId]))?.missing.find((gone) => gone.docId === docId);
    if (missing) throw new MissingSourceRead(doc.name);
    return doc;
  }
  const bytes = new Uint8Array(fs.readFileSync(from.file));
  if (docIdFor(sha256(bytes)) !== docId) throw new MissingSourceRead(from.name);
  return docs.wantedPreview({ docId, doc: from.name }, bytes);
}

/** The text a workbook was sent as: a cut that was sent with its list of rectangles not shown, or without it. */
function sentText(page: WorkbookPage, textHash: string): string | undefined {
  return [page.text, workbookPageText(page)].find((text) => sha256(new TextEncoder().encode(text)) === textHash);
}

/** A source is still in its deal or place; nothing is read from it (#411). */
export function sourcePresent(docs: RereadDocs) {
  return async (record: SourceRecord): Promise<void> => {
    await baseDoc(docs, record);
  };
}

/** The source as a document that can be read now, made the way it was first sent. */
export function rereadSource(docs: RereadDocs, prepareWorkbook: ModelService['prepareWorkbook']) {
  return async (record: SourceRecord): Promise<WantedDoc> => {
    const base = await baseDoc(docs, record);
    const recipe = record.workbook;
    if (!recipe) return wantedSection(base, record.section);
    const options = recipe.sheet ? { sheet: recipe.sheet, rows: recipe.rows, columns: recipe.columns } : undefined;
    const page = await prepareWorkbook?.({ name: base.name, bytes: await base.read() }, options);
    if (!page?.ok) throw new MissingSourceRead(base.name, page && resultError(page.error));
    // a workbook that changed since is not sent in place of the one the model was shown
    const shown = sentText(page.value, recipe.textHash);
    if (!shown) throw new MissingSourceRead(base.name);
    return wantedSection(wantedWorkbook(base, { ...page.value, text: shown }), record.section);
  };
}
