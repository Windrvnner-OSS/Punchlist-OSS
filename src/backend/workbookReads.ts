import { cellPlace } from '../domain/sheets';
import type { AgentKit, Sent, WorkbookProjection } from './agentKit';
import { isStorableWorkbook, workbookPageText } from './modelDocuments';
type WorkbookReader = Pick<AgentKit, 'prepareWorkbook'>;

export function createWorkbookProjection({ prepareWorkbook }: WorkbookReader) {
  if (!prepareWorkbook) return;
  const project: WorkbookProjection = async (doc) => {
    const page = await prepareWorkbook(doc);
    if (!page.ok) return page;
    return { ok: true, value: { ...page.value, text: workbookPageText(page.value) } };
  };
  return project;
}

export function projectsWorkbook(reader: Pick<WorkbookReader, 'prepareWorkbook'>, doc: Sent['rec']): boolean {
  return !!reader.prepareWorkbook && isStorableWorkbook(doc.name);
}

export const hasUnshownWorkbookRows = ({ workbook }: Sent): boolean => !!workbook?.remaining.length;

// #2248: Compare worksheet cells across grid blocks, keeping punctuation in the sheet name.
export function workbookCellKey(sheetCell: string) {
  const place = cellPlace(sheetCell);
  return place && JSON.stringify([place.sheet.toLowerCase(), place.row, place.column]);
}

export function projectedCellWasShown({ workbook }: Sent, cellLocation: string): boolean {
  // #2248: Only an unprojected upload can be whole without known sheet bounds.
  if (!workbook?.shown) return !!workbook?.whole;
  const cell = cellPlace(cellLocation);
  if (!cell) return false;
  const row = cell.row + 1;
  const column = cell.column + 1;
  return workbook.shown.some((range) => range.sheet.toLowerCase() === cell.sheet.toLowerCase()
    && row >= range.rows.first && row <= range.rows.last
    && column >= range.columns.first && column <= range.columns.last);
}
