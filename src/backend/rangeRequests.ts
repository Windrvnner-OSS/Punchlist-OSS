import { chained } from '../domain/errors';
import { failureText, errorText, resultValue } from '../domain/result';
import type { SheetPreviewOptions } from '../ports/sheetRead';
import { sameDoc } from './agentBatches';
import type { AgentKit, Sent, WorkbookProjection } from './agentKit';
import { withEarlierCoverage } from './agentRun';
import { asData } from './documentData';
import { rangeOptions } from './agentWorkbookRead';
import { isObject, readJson } from './lenient';
import { isTooLong } from './limits';
import { workbookRemainders, type NamedRectangle, type WorkbookPage } from './modelWorkbook';
import { sourceKey } from './presentSources';
import { docHandle } from './recordIds';

type RangeRequest = { docs: string[]; options: SheetPreviewOptions };
type ParsedRequests = { requests: RangeRequest[]; invalid: unknown[] };
type Prepare = NonNullable<AgentKit['prepareWorkbook']>;

const RANGE_SHAPE = '{"docs":["…"],"sheet":"…","rows":{"first":1,"last":2},"columns":{"first":1,"last":3}}';

export function rangeReplyShape(shape: string): string {
  return shape.replace(/}\s*$/, `, "ranges": [${RANGE_SHAPE}]}`);
}

export function rangesPrompt(sent: Sent[]): string {
  if (!sent.some(({ workbook }) => workbook?.remaining.length)) return '';
  return ' To read more cells, add "ranges" with the listed document handle, sheet, and inclusive, one-based '
    + 'rows and columns. You can copy an unshown rectangle or ask for a smaller slice. Revise the answer after '
    + 'reading the requested cells. You may reply with just "ranges" if you need to read more before answering.';
}

export function previousRangeListing(sent: Sent[], earlier: Sent[], spansDeals: boolean): string {
  const attached = new Set(sent.map((doc) => docHandle(doc, spansDeals)));
  const ranges = earlier.flatMap((doc) => {
    const handle = docHandle(doc, spansDeals);
    return doc.workbook && !attached.has(handle) ? workbookRemainders(handle, doc.workbook) : [];
  });
  return ranges.length ? `\n\nRectangles not shown for earlier workbooks:\n${ranges.join('\n')}` : '';
}

export function parseRangeRequests(reply: Record<string, unknown>): ParsedRequests {
  const requests: RangeRequest[] = [];
  const invalid: unknown[] = [];
  if (!Object.hasOwn(reply, 'ranges')) return { requests, invalid };
  if (!Array.isArray(reply.ranges)) return { requests, invalid: [reply.ranges] };
  for (const entry of reply.ranges) {
    const docs = isObject(entry) ? entry.docs : undefined;
    if (!isObject(entry) || !Array.isArray(docs) || !docs.length || !docs.every((doc) => typeof doc === 'string')
      || entry.sheet === undefined || entry.rows === undefined || entry.columns === undefined) {
      invalid.push(entry);
      continue;
    }
    requests.push({ docs, options: rangeOptions(entry)! });
  }
  return { requests, invalid };
}

// #2248: Subtract the shown intersection, leaving at most four disjoint rectangles.
function subtract(range: NamedRectangle, shown: NamedRectangle): NamedRectangle[] {
  if (range.sheet.toLowerCase() !== shown.sheet.toLowerCase()) return [range];
  const rows = {
    first: Math.max(range.rows.first, shown.rows.first),
    last: Math.min(range.rows.last, shown.rows.last),
  };
  const columns = {
    first: Math.max(range.columns.first, shown.columns.first),
    last: Math.min(range.columns.last, shown.columns.last),
  };
  if (rows.first > rows.last || columns.first > columns.last) return [range];
  return [
    { ...range, rows: { first: range.rows.first, last: rows.first - 1 } },
    { ...range, rows: { first: rows.last + 1, last: range.rows.last } },
    { ...range, rows, columns: { first: range.columns.first, last: columns.first - 1 } },
    { ...range, rows, columns: { first: columns.last + 1, last: range.columns.last } },
  ].filter(({ rows, columns }) => rows.first <= rows.last && columns.first <= columns.last);
}

function unshown(ranges: NamedRectangle[], shown: NamedRectangle[]): NamedRectangle[] {
  return shown.reduce((remaining, page) => remaining.flatMap((range) => subtract(range, page)), ranges);
}

export function withUnshownRanges(page: WorkbookPage): WorkbookPage {
  return page.shown ? { ...page, remaining: unshown(page.remaining, page.shown) } : page;
}

function covered(options: SheetPreviewOptions, page: WorkbookPage): boolean {
  const { sheet, rows, columns } = options;
  const valid = (axis: typeof rows) => axis && Number.isInteger(axis.first) && Number.isInteger(axis.last)
    && axis.first >= 1 && axis.last >= axis.first;
  if (!sheet || !rows || !columns || !valid(rows) || !valid(columns)) return false;
  return page.shown ? !unshown([{ sheet, rows, columns }], page.shown).length : false;
}

function requestKey(handle: string, { sheet, rows, columns }: SheetPreviewOptions): string {
  return JSON.stringify([handle, sheet, rows?.first, rows?.last, columns?.first, columns?.last]);
}

function mergeRangePage(earlier: WorkbookPage, page: WorkbookPage): WorkbookPage {
  if (page.whole) return withEarlierCoverage(earlier, page)!;
  const fresh = page.shown && earlier.shown ? unshown(page.shown, earlier.shown) : page.shown;
  const merged = withEarlierCoverage(earlier, { ...page, shown: fresh })!;
  return withUnshownRanges({ ...merged, remaining: earlier.remaining });
}

export function withRangeCoverage(doc: Sent, read: Sent[]): Sent {
  if (!doc.workbook) return doc;
  const previous = read.find((source) => sameDoc(source, doc))?.workbook;
  return previous ? { ...doc, workbook: mergeRangePage(previous, doc.workbook) } : doc;
}

export function rangedWorkbookProjection(prepare?: Prepare): WorkbookProjection | undefined {
  if (!prepare) return;
  return async (doc) => {
    const page = await prepare(doc);
    return page.ok ? { ...page, value: withUnshownRanges(page.value) } : page;
  };
}

type RangeRead = { prepare: Prepare; notes: string[]; exhaustive?: boolean };

async function readRange(doc: Sent, options: SheetPreviewOptions, { prepare, notes, exhaustive }: RangeRead) {
  try {
    const page = await prepare(doc, options);
    if (exhaustive) return resultValue(page);
    if (page.ok) return page.value;
    notes.push(`${JSON.stringify(options)}: ${failureText(page.error)}`);
  } catch (error) {
    if (exhaustive) throw chained(`${doc.rec.name} ${JSON.stringify(options)}`, error);
    notes.push(`${JSON.stringify(options)}: ${errorText(error)}`);
  }
}

// #2248: Validate a large request through the reader before advancing past an already shown page.
async function readUnshownRange(
  doc: Sent, options: SheetPreviewOptions, previous: WorkbookPage, read: RangeRead,
) {
  const page = await readRange(doc, options, read);
  if (!page || !previous.shown) return;
  if (!page.shown || unshown(page.shown, previous.shown).length) return page;
  const { sheet, rows, columns } = options;
  if (!sheet || !rows || !columns) return;
  const [next] = unshown([{ sheet, rows, columns }], previous.shown);
  if (next) return readRange(doc, next, read);
}

export function rangeOnly(reply: Record<string, unknown>) {
  return Object.hasOwn(reply, 'ranges')
    && Object.keys(reply).every((key) => key === 'ranges' || key === 'need');
}

export function keepRangeAnswer(reply: Record<string, unknown>, previous?: Record<string, unknown>) {
  return previous && rangeOnly(reply) ? { ...previous, ...reply } : reply;
}

/** #2248: A refused page leaves earlier coverage intact and names the provider's reason. */
export function rangeRefusal(doc: Sent | undefined, error: unknown): string | undefined {
  const range = doc?.workbook?.range;
  if (doc && range && isTooLong(error)) return `${doc.rec.name} ${JSON.stringify(range)}: ${errorText(error)}`;
}

export function rangeRevision(reply: Record<string, unknown>, notes?: string[]): string {
  const { ranges: _, ...answer } = reply;
  const carried = '\n\nRevise the full earlier answer using this additional evidence. Earlier answer:\n'
    + asData(JSON.stringify(answer));
  const errors = notes?.length ? `\n\nWorkbook range read errors:\n${asData(notes.join('\n'))}` : '';
  return carried + errors;
}

export async function readRequestedRanges(
  parsed: ParsedRequests, resolve: (handle: string) => Sent | undefined, prepare: Prepare,
  earlier: Sent[], handled: Set<string>, exhaustive?: boolean,
): Promise<{ added: Sent[]; notes: string[] }> {
  const notes: string[] = [];
  const added: Sent[] = [];
  const latest = new Map(earlier.map((doc) => [sourceKey(doc.dealId, doc.rec.docId), doc.workbook]));
  for (const entry of parsed.invalid) {
    const key = JSON.stringify(entry);
    if (handled.has(key)) continue;
    handled.add(key);
    notes.push(`Invalid workbook range request: ${key}`);
  }
  const selections = parsed.requests.flatMap(({ docs, options }) => docs.map((handle) => ({ handle, options })));
  for (const { handle, options } of selections) {
    const key = requestKey(handle, options);
    if (handled.has(key)) continue;
    handled.add(key);
    const doc = resolve(handle);
    if (!doc?.workbook) {
      notes.push(`Workbook range request names a workbook outside this round: ${handle}`);
      continue;
    }
    const source = sourceKey(doc.dealId, doc.rec.docId);
    const previous = latest.get(source) ?? doc.workbook;
    if (covered(options, previous)) continue;
    const page = await readUnshownRange(doc, options, previous, { prepare, notes, exhaustive });
    if (!page) continue;
    const workbook = mergeRangePage(previous, page);
    latest.set(source, workbook);
    added.push({ ...doc, workbook: page });
  }
  return { added, notes };
}

export type RangeReply = { shape: string; keys: string[]; ranges?: boolean };

export function workbookReply(reply: RangeReply, sent: Sent[], enabled?: boolean): RangeReply {
  if (!enabled || !sent.some(({ workbook }) => workbook)) {
    return { shape: reply.shape, keys: reply.keys.filter((key) => key !== 'ranges') };
  }
  return { shape: rangeReplyShape(reply.shape), keys: reply.keys, ranges: true };
}

export function isRangeReply(reply: Record<string, unknown> | null, enabled?: boolean): boolean {
  return !!(enabled && reply && Object.hasOwn(reply, 'ranges')
    && (!Array.isArray(reply.ranges) || reply.ranges.length));
}

export function withoutRangeRequests(text: string, keys: string[]): string {
  const reply = readJson(text, keys);
  if (!reply || !Object.hasOwn(reply, 'ranges')) return text;
  const { ranges: _, ...answer } = reply;
  return JSON.stringify(answer);
}
