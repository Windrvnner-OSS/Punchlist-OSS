import { currentCall } from './agentCalls';
import { sameDoc } from './agentBatches';
import { uniqueDisplayedPath } from './recordIds';
import { failureText } from '../domain/result';
import type { SheetPreviewOptions } from '../ports/sheetRead';
import type { AgentKit, DealDoc } from './agentKit';
import type { AgentRun } from './agentRun';
import { isStorableWorkbook } from './modelDocuments';
import { workbookRemainders, type WorkbookPage } from './modelWorkbook';
import type { ToolSpec } from './service';

const axes = {
  type: 'object',
  properties: { first: { type: 'integer' }, last: { type: 'integer' } },
  required: ['first', 'last'],
};

const workbookReadFields = {
  sheet: { type: 'string', description: 'Worksheet name. Applies when reading one workbook.' },
  rows: axes,
  columns: axes,
};

export const WORKBOOK_READ_HELP = ' For one workbook, you can give "sheet", "rows" and "columns". '
  + 'Each range has inclusive, 1-based "first" and "last" coordinates. Use the returned ranges to read more.';

export function readToolSpec(
  description: string, docsDescription: string, notes: { type: string; description: string }, workbooks: boolean,
): ToolSpec {
  return {
    name: 'read',
    description,
    parameters: {
      type: 'object',
      properties: {
        docs: { type: 'array', items: { type: 'string' }, description: docsDescription },
        ...(workbooks ? workbookReadFields : {}),
        notes,
      },
      required: ['docs'],
    },
  };
}

export function rangeOptions(reply: Record<string, unknown>): SheetPreviewOptions | undefined {
  const { sheet, rows, columns } = reply;
  if (sheet === undefined && rows === undefined && columns === undefined) return undefined;
  // Inline tool calls are untyped. The sheet reader validates the coordinates as supplied.
  return {
    sheet: sheet === undefined || typeof sheet === 'string' ? sheet : '',
    rows: rows as SheetPreviewOptions['rows'],
    columns: columns as SheetPreviewOptions['columns'],
  };
}

export function continuation(run: AgentRun, doc: DealDoc, workbook: WorkbookPage, separator = '\n'): string {
  if (!workbook.remaining.length) return '';
  const handle = run.idOf(doc);
  const calls = workbookRemainders(handle, workbook);
  return `\nRectangles not shown for ${handle}. Call read with these arguments:${separator}${calls.join(separator)}`;
}

async function prepareReadBatch(
  batch: DealDoc[], prepare: NonNullable<AgentKit['prepareWorkbook']>, options?: SheetPreviewOptions,
  unread?: (doc: DealDoc) => void,
) {
  const workbooks = new Map<DealDoc, WorkbookPage>();
  const ready: DealDoc[] = [];
  const errors: string[] = [];
  for (const doc of batch) {
    if (isStorableWorkbook(doc.rec.name)) {
      const result = await prepare(doc, options);
      if (!result.ok) {
        if (result.error.kind !== 'invalid') unread?.(doc);
        errors.push(failureText(result.error));
        continue;
      }
      workbooks.set(doc, result.value);
    }
    ready.push(doc);
  }
  return { ready, workbooks, errors };
}

/** A second projection would replace the workbook attachment already selected for this turn. */
function projectedThisTurn(run: AgentRun, doc: DealDoc): boolean {
  return !!currentCall()?.reads.attached && run.whole.some((sent) => !!sent.workbook && sameDoc(sent, doc));
}

export async function readAgentDocuments(
  run: AgentRun, names: string[], width: number, reply: Record<string, unknown>, unread?: (doc: DealDoc) => void,
): Promise<string> {
  const options = rangeOptions(reply);
  const prepare = run.kit.prepareWorkbook;
  if (!options && !prepare) return run.read(names, width);
  const { picked, missing } = run.pickRead(names);
  const wrongSource = names.length !== 1 || picked.some(({ rec }) => !isStorableWorkbook(rec.name));
  const invalid = options && (wrongSource ? 'Sheet and range options require one workbook.'
    : !prepare ? 'This model route does not support workbook range reads.' : undefined);
  if (invalid) {
    run.attachReadBatch([], [], width, []);
    return run.refuse(invalid);
  }
  const batch = run.firstReadBatch(picked, width);
  const deferred = batch.filter((doc) => projectedThisTurn(run, doc));
  const nextBatch = batch.filter((doc) => !deferred.includes(doc));
  const { ready, workbooks, errors } = await prepareReadBatch(nextBatch, prepare!, options, unread);
  const result = run.attachReadBatch(picked, ready, width, missing, workbooks);
  if (!ready.length && !deferred.length) return run.refuse(errors.length ? errors.join('\n') : result);
  const next = [...workbooks].map(([doc, page]) => continuation(run, doc, page)).join('');
  const later = deferred.map((doc) => `Not attached: ask again after this turn for ${run.idOf(doc)}.`);
  return [result + next, ...later, ...errors].join('\n');
}

export function resolveReadNames(
  names: string[], opened: DealDoc[], records: DealDoc[], idOf: (doc: DealDoc) => string, where: AgentKit['where'],
) {
  const picked: DealDoc[] = [];
  const missing: string[] = [];
  for (const name of names) {
    // Try the literal path first because a document's own name may start or end with a bracket or quote.
    const said = name.trim();
    const unwrapped = said.replace(/^["'`[]+|["'`\]]+$/g, '');
    const found = opened.find((doc) => idOf(doc) === name) ?? records.find((doc) => idOf(doc) === name)
      ?? uniqueDisplayedPath(records, ({ rec, dealId }) => where(rec, dealId), said, unwrapped);
    if (found && !picked.some((doc) => sameDoc(doc, found))) picked.push(found);
    else if (!found) missing.push(unwrapped);
  }
  return { picked, missing };
}
