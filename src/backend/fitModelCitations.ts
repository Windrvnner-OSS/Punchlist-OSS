import { CSV_SHEET, cellPlace, isCsvName, sameSheetName } from '../domain/sheets';
import { invalidMarkers, markerProblem, renumberMarkers, sourcePlaceKey } from '../domain/cite';
import type { Source } from '../domain/model';
import type { Cited, FitAnswer, Sent } from './agentKit';
import type { DocRecord } from './documents';
import { list, pageSpanOf } from './lenient';
import { sentAs } from './recordIds';
import { projectedCellWasShown } from './workbookReads';
import { isModelSheet } from './modelDocuments';

type CitationContext = {
  records: (dealId: string) => DocRecord[];
  where: (rec: DocRecord, dealId: string) => string;
  cleanOf: (dealId: string) => ReadonlyMap<string, unknown>;
  reportInvalid: (dealId: string, problem: string) => void;
};

/** #42 #114: a .csv has one sheet, so a cell citing any other sheet names a place that is not in the file. */
function csvCellOnItsSheet(sent: Sent, cell: string): boolean {
  const sheet = cellPlace(cell)?.sheet;
  return !isCsvName(sent.rec.name) || (sheet !== undefined && sameSheetName(sheet, CSV_SHEET));
}

/** Resolve a model location against the document as sent or its page count after sending. */
function citationLocation(citation: Cited, sent: Sent, records: CitationContext['records']): string | undefined {
  if (isModelSheet(sent.rec.name)) {
    if (typeof citation.cell !== 'string') return undefined;
    const cell = (citation.cell.includes('!') || typeof citation.sheet !== 'string'
      ? citation.cell : `${citation.sheet}!${citation.cell}`).trim();
    return cellPlace(cell) && projectedCellWasShown(sent, cell) && csvCellOnItsSheet(sent, cell) ? cell : undefined;
  }
  // Word and PowerPoint pages can be counted when the file is first sent.
  const pages = sent.rec.pages ?? records(sent.dealId).find((record) => record.docId === sent.rec.docId)?.pages;
  const span = pageSpanOf(citation.page);
  const beyondEnd = span !== null && pages !== undefined && span.to > pages;
  if (span === null || span.from < 1 || span.to < span.from || beyondEnd) return undefined;
  // A cited range stays a range, so its quote is checked against every page in it.
  return span.from === span.to ? `p. ${span.from}` : `p. ${span.from}-${span.to}`;
}

type Placement = {
  blacklines: Map<string, ReadonlyMap<string, unknown>>;
  sources: Source[];
  renumber: Map<number, number>;
  placed: Map<string, number>;
};

/** Assign the source's new number and keep the first non-blank quote for a repeated location. */
function placeCitation(
  state: Placement, context: CitationContext, shown: Sent, citation: Cited,
  loc: string, original: number, withDeal: boolean, once: boolean,
): void {
  const { dealId, rec } = shown;
  const quote = typeof citation.quote === 'string' ? citation.quote : '';
  const key = sourcePlaceKey({ dealId, docId: rec.docId, loc });
  const at = once ? state.placed.get(key) : undefined;
  state.renumber.set(original, at ?? state.sources.length + 1);
  if (at) {
    const first = state.sources[at - 1];
    if (!first.quote?.trim() && quote.trim()) first.quote = quote;
    return;
  }
  state.placed.set(key, state.sources.length + 1);
  const pairs = state.blacklines.get(dealId) ?? context.cleanOf(dealId);
  state.blacklines.set(dealId, pairs);
  state.sources.push({
    doc: rec.name, loc, docId: rec.docId, ...(quote ? { quote } : {}),
    ...(withDeal ? { dealId } : {}),
    // A blackline's page is the model's reading of it.
    ...(pairs.has(rec.docId) ? { reading: true } : {}),
  });
}

/** Keep the sources we can stand behind and renumber the text to match their order. */
export function fitModelCitations(context: CitationContext): FitAnswer {
  return (text, cited, sent, { withDeal = false, once = false, keepInvalid = false } = {}) => {
    const state: Placement = { blacklines: new Map(), sources: [], renumber: new Map(), placed: new Map() };
    const citations = list(cited) as Cited[];
    citations.forEach((citation, index) => {
      const shown = sentAs(citation?.doc ?? citation?.document, sent, context.where);
      if (!shown) return;
      const loc = citationLocation(citation, shown, context.records);
      if (loc) placeCitation(state, context, shown, citation, loc, index + 1, withDeal, once);
    });
    const { sources, renumber } = state;
    const raw = String(text ?? '');
    const unplaced = citations.flatMap((_citation, index) => renumber.has(index + 1) ? [] : [index + 1]);
    const invalid = invalidMarkers(raw, citations.length);
    if (keepInvalid && invalid.length) {
      context.reportInvalid(sent[0]?.dealId ?? '', invalid.map(markerProblem).join(' '));
    }
    const out = renumberMarkers(raw, renumber, citations.length, once, keepInvalid)
      .replace(/\{([^{}|]+)\|[^{}]*\}/g, '$1');
    return { text: out, sources, unplaced, invalid, sourceRefs: renumber };
  };
}
