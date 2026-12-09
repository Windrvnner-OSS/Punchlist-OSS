// #417: A later checklist batch can cite only the earlier sources shown for that item.
import type { Sent } from './agentKit';
import type { DocRecord } from './documents';
import { readJson } from './lenient';
import { checklistPlaces, type Seen, weakOne } from './ownReads';
import { overlongText } from './overlongText';
import { docsUnusable, idsNotGiven, unknownValuesReason, unsentCitations } from './recordIds';

type Item = { id: string };
type Where = (rec: DocRecord, dealId: string) => string;

export function carryChecklistSources(
  items: Item[], earlier: ReadonlyMap<string, Seen> | undefined, sent: ReadonlyMap<string, Sent> | undefined,
) {
  return new Map(items.map(({ id }) => [
    id, checklistPlaces(earlier?.get(id)).flatMap(({ docId }) => {
      const doc = docId && sent?.get(docId);
      return doc ? [doc] : [];
    }),
  ]));
}

export function checklistSources(current: Sent[], carried: Sent[]): Sent[] {
  return [...new Map([...carried, ...current].map((doc) => [doc.rec.docId, doc])).values()];
}

/** A check reply has a list of rows, or the same rows keyed by item ID. */
export const checkRows = (items: unknown): Record<string, unknown>[] => (Array.isArray(items) ? items
  : Object.entries(items as Record<string, unknown>)
    .map(([id, v]) => (v && typeof v === 'object' ? { id, ...(v as object) } : { id, result: v })));

export function checkUnusable(
  items: Item[], sent: () => Sent[], carried: (id: string) => Sent[], listed: () => string[], where: Where,
) {
  const ids = items.map(({ id }) => id);
  let citationOnly: { reason: string; items: Set<unknown> } | undefined;
  const unusable = (text: string) => {
    citationOnly = undefined;
    const current = sent();
    const union = checklistSources(current, ids.flatMap(carried));
    const docs = docsUnusable(union, false, ['items'], where, ids, [], listed())(text);
    const said = readJson(text, ['items'])?.items;
    const rows = said && typeof said === 'object' ? checkRows(said) : [];
    const other = unknownValuesReason(rows.map((row) => row?.id), ids) || overlongText(text);
    const rejected = new Set<unknown>();
    const citations = idsNotGiven(rows.flatMap((row) => {
      const earlier = typeof row?.id === 'string' ? carried(row.id) : [];
      const unknown = unsentCitations(row, checklistSources(current, earlier), false, where);
      if (unknown.length) rejected.add(row?.id);
      return unknown;
    }));
    const reason = docs || citations || other;
    if (citations && !other && (!docs || docs === citations)) citationOnly = { reason: citations, items: rejected };
    return reason;
  };
  return Object.assign(unusable, {
    rejectedItems(error?: Error): Set<unknown> | undefined {
      const reason = (error as { reason?: unknown } | undefined)?.reason;
      return citationOnly && citationOnly.reason === reason ? citationOnly.items : undefined;
    },
  });
}

/** #417: Only rows rejected for their citations can preserve a prior finding. */
export function checklistRejections<T extends Map<string, Seen>>(out: T, items: Item[], rejected?: Set<unknown>): T {
  for (const { id } of items) {
    if (rejected?.has(id)) out.set(id, { ...weakOne, unshownCitation: true });
  }
  return out;
}
