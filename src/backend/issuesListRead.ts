import { fail, ok, type Result } from '../domain/result';
import type { Ask, Sent } from './agentKit';
import { causeOf, failure } from './aiFailure';
import { isObject, readJson } from './lenient';
import type { issuesListReplies } from './issuesListReplies';
import { UNREAD_REPLY } from './limits';
import type { issuesListFile } from './modelSourceLoading';
import { projectedCellWasShown, workbookCellKey } from './workbookReads';
import { readEveryWorkbookRange } from './workbookRangeRounds';

type File = Extract<Awaited<ReturnType<typeof issuesListFile>>, { ok: true }>['value'];
type Point = { n: string; text: string };
type Page = Pick<File, 'files' | 'preparation' | 'sent'>;
type AskPoints = ReturnType<typeof issuesListReplies>['askIssueArray'];

const given = (value: unknown) => typeof value === 'string' ? value : '';

function pointPlace(doc: Sent, row: unknown) {
  if (!isObject(row)) return null;
  const sheetCell = `${given(row.sheet)}!${given(row.cell)}`;
  return projectedCellWasShown(doc, sheetCell) ? workbookCellKey(sheetCell) : null;
}

function pointScope(doc: Sent): string {
  if (!doc.workbook) return '';
  const range = doc.workbook.range;
  const area = range ? ` in the grid block ${JSON.stringify(range)}` : ' in the sheet grid blocks';
  return ` List only points whose cells are${area}. The outline is context. Give each point's "sheet" and "cell".`;
}

async function readPoints(
  name: string, source: Page, model: Ask['model'], ask: AskPoints, seen: Set<string>,
) {
  const [doc] = source.sent;
  const prompt = [
    `${name} is an issues list: the points one party raises on a deal's documents. List every point of it, in order.`,
    'For each: "n": its number or reference as the list writes it ("" when it has none); "text": the point, in the',
    "list's own words exactly as written. Never reword, shorten or merge. Leave out headings, introductions",
    'and notes that raise no point.' + pointScope(doc),
    `Reply as JSON: {"points": [{"n": "1", "text": "…"${doc.workbook ? ', "sheet": "…", "cell": "A1"' : ''}}]}`,
  ].join('\n');
  const unusable = doc.workbook ? (text: string) => {
    const points = readJson(text, ['points'])?.points;
    return Array.isArray(points) && points.some((row) => !pointPlace(doc, row))
      && 'Each point must name its sheet and a cell in this grid block.';
  } : undefined;
  const rows = await ask<Record<string, unknown>>(
    { model, files: source.files, preparation: source.preparation, prompt, unusable }, 'points',
  );
  const points: Point[] = [];
  const places = new Set<string>();
  const entries = new Set<string>();
  for (const row of rows) {
    const text = given(row?.text);
    if (!text.trim()) continue;
    const point = { n: given(row?.n), text };
    if (doc.workbook) {
      const place = pointPlace(doc, row)!;
      // #2248: A cell can list distinct points. Never import that cell again on a later page.
      const entry = JSON.stringify([place, point.n, point.text]);
      if (seen.has(place) || entries.has(entry)) continue;
      places.add(place);
      entries.add(entry);
    }
    points.push(point);
  }
  for (const place of places) seen.add(place);
  return points;
}

export async function readIssuesList(
  name: string, source: File, model: string, ask: AskPoints,
): Promise<Result<Point[]>> {
  const seen = new Set<string>();
  try {
    const points: Point[] = [];
    await readEveryWorkbookRange(source, source.prepare,
      (page) => source.send(page.workbook!), async (dispatch) => {
        points.push(...await readPoints(name, dispatch, model, ask, seen));
        return {};
      });
    return ok(points);
  } catch (error) {
    if ((error as { code?: string })?.code === 'unread') {
      return fail({ kind: 'failed', message: UNREAD_REPLY, cause: causeOf(error) });
    }
    return failure(error, 'The file could not be read');
  }
}
