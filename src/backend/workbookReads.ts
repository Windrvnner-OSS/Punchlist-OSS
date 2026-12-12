import { cellPlace } from '../domain/sheets';
import type { AgentKit, Sent, WorkbookProjection } from './agentKit';
import { isStorableWorkbook, workbookPageText } from './modelDocuments';
import { sourceKey } from './presentSources';

type WorkbookReader = Pick<AgentKit, 'prepareWorkbook' | 'words'>;

export function createWorkbookProjection({ prepareWorkbook, words }: WorkbookReader) {
  return (query?: string, earlier: Sent[] = []): WorkbookProjection | undefined => {
    if (!prepareWorkbook) return undefined;
    if (query === undefined) return firstWorkbookProjection(prepareWorkbook);
    const coverage = new Map(earlier.map((doc) => [sourceKey(doc.dealId, doc.rec.docId), doc.workbook]));
    return async ({ dealId, rec }) => {
      const previous = coverage.get(sourceKey(dealId, rec.docId));
      const page = await prepareWorkbook({ dealId, rec }, undefined, {
        words: words(query, dealId), remaining: previous?.remaining,
      });
      if (!page.ok || !page.value.shown || !previous?.shown) return page;
      return { ok: true, value: { ...page.value, shown: [...previous.shown, ...page.value.shown] } };
    };
  };
}

/** Search reads send the same first-page text as a direct workbook upload (#2248). */
function firstWorkbookProjection(prepareWorkbook: NonNullable<WorkbookReader['prepareWorkbook']>): WorkbookProjection {
  return async (doc) => {
    const page = await prepareWorkbook(doc);
    if (!page.ok) return page;
    return { ok: true, value: { ...page.value, text: workbookPageText(page.value) } };
  };
}

export function projectsWorkbook(reader: Pick<WorkbookReader, 'prepareWorkbook'>, doc: Sent['rec']): boolean {
  return !!reader.prepareWorkbook && isStorableWorkbook(doc.name);
}

export const hasUnshownWorkbookRows = ({ workbook }: Sent): boolean => !!workbook?.remaining.length;

export function unshownWorkbooks(sent: Sent[]) {
  return sent.filter(hasUnshownWorkbookRows).map(({ dealId, rec }) => ({ dealId, rec }));
}

export function readNeedPrompt(sent: Sent[]): string {
  const missingDocument = ' If a document you were not given is needed to answer, '
    + 'add "need": ["a few words describing it"].';
  if (!sent.some(hasUnshownWorkbookRows)) return missingDocument;
  return missingDocument + ' If rows of a workbook are needed, add to "need" the sheet and words or other wordings'
    + ' the missing row\'s label may use.';
}

export function projectedCellWasShown({ workbook }: Sent, cellLocation: string): boolean {
  if (!workbook?.shown) return true;
  const cell = cellPlace(cellLocation);
  if (!cell) return false;
  const row = cell.row + 1;
  const column = cell.column + 1;
  return workbook.shown.some((range) => range.sheet.toLowerCase() === cell.sheet.toLowerCase()
    && row >= range.rows.first && row <= range.rows.last
    && column >= range.columns.first && column <= range.columns.last);
}
