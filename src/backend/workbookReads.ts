import { cellPlace } from '../domain/sheets';
import type { AgentKit, Sent, WorkbookProjection } from './agentKit';
import { isStorableWorkbook, workbookPageText } from './modelDocuments';
type WorkbookReader = Pick<AgentKit, 'prepareWorkbook'>;

export function createWorkbookProjection({ prepareWorkbook }: WorkbookReader, inAttachment = false) {
  if (!prepareWorkbook || !inAttachment) return prepareWorkbook;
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

export function projectedCellWasShown({ workbook }: Sent, cellLocation: string): boolean {
  if (workbook?.whole) return true;
  if (!workbook?.shown) return false;
  const cell = cellPlace(cellLocation);
  if (!cell) return false;
  const row = cell.row + 1;
  const column = cell.column + 1;
  return workbook.shown.some((range) => range.sheet.toLowerCase() === cell.sheet.toLowerCase()
    && row >= range.rows.first && row <= range.rows.last
    && column >= range.columns.first && column <= range.columns.last);
}
