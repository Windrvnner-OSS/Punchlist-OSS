import type { Source } from '../domain/model';
import type { ChecklistRow } from '../ports';
import { placesNamed } from './quoteCheck';

export type Outcome = 'ok' | 'finding' | 'gap' | 'unsettled';

interface ChecklistRowOutcome {
  result?: Outcome;
  text?: string;
  at?: string;
  finding?: string;
  need?: string;
  why?: string;
  sources?: ChecklistRow['sources'];
  trail?: ChecklistRow['searched'];
}

type ChecklistRowItem = { id: string; text?: string };

function countsReadDocuments(result: Outcome | undefined): boolean {
  return !!result && result !== 'unsettled';
}

/** The caller selects the named documents and evidence that belong to this view. */
export function projectChecklistRow(
  item: ChecklistRowItem,
  outcome: ChecklistRowOutcome | undefined,
  documents: { given: Readonly<ChecklistRow['docs']>; unreadable: ReadonlySet<string> },
): ChecklistRow {
  const result = outcome?.result;
  const gap = result === 'gap';
  const given = countsReadDocuments(result) ? documents.given : [];
  const docs: ChecklistRow['docs'] = [];
  const unread: ChecklistRow['docs'] = [];
  for (const readDocument of given) {
    const group = gap && documents.unreadable.has(readDocument.docId) ? unread : docs;
    group.push(readDocument);
  }
  return {
    id: item.id,
    text: outcome?.text ?? item.text ?? '',
    result: result === 'ok' ? 'satisfied' : result ?? 'unchecked',
    ...(result === 'finding' && outcome?.finding ? { findingId: outcome.finding } : {}),
    ...(gap && outcome?.need ? { need: outcome.need } : {}),
    docs,
    ...(unread.length ? { unread } : {}),
    ...(result === 'ok' && outcome?.sources?.length ? { sources: outcome.sources } : {}),
    ...(result === 'unsettled' && outcome?.why ? { why: outcome.why } : {}),
    ...(result && outcome?.at ? { at: outcome.at } : {}),
    ...(gap && outcome?.trail?.length ? { searched: outcome.trail } : {}),
  };
}

interface LiveOutcome extends ChecklistRowOutcome {
  docs?: string[];
  where?: Omit<Source, 'doc'>[];
}

/** Cited places take precedence over read documents when deciding whether a satisfied result still stands. */
export function unmoored(outcome: LiveOutcome | undefined, hasDocument: (docId: string) => boolean): boolean {
  if (outcome?.result !== 'ok') return false;
  return outcome.where?.length
    ? !outcome.where.some(({ docId }) => hasDocument(docId))
    : !outcome.docs?.some(hasDocument);
}

/** Apply current-document policy only when listing the latest standing, never to recorded round evidence. */
export function projectLiveChecklistRow(
  item: ChecklistRowItem,
  outcome: LiveOutcome | undefined,
  names: Map<string, string>,
  unreadable: ReadonlySet<string>,
): ChecklistRow {
  if (outcome && unmoored(outcome, (docId) => names.has(docId))) {
    const why = 'The documents it was settled on are no longer in this deal.';
    return projectChecklistRow(item, { ...outcome, result: 'unsettled', why }, { given: [], unreadable });
  }
  const docIds = countsReadDocuments(outcome?.result) ? outcome?.docs ?? [] : [];
  const given = docIds.filter((docId) => names.has(docId)).map((docId) => ({ docId, name: names.get(docId)! }));
  const sources = outcome?.result === 'ok' && outcome.where ? placesNamed(outcome.where, names) : undefined;
  return projectChecklistRow(item, outcome && { ...outcome, sources }, { given, unreadable });
}
