import { WORKSTREAMS, type ListPoint } from '../domain/model';
import { fail, notFound, ok, rejected, type Result } from '../domain/result';
import type { DocumentRef, IssuePoint } from '../ports';
import { ImportIssuesList } from './commands/issuesList';
import { sameContent } from '../domain/versions';
import { issuesListDestinations, issuesListReviewPlan } from './issuesListJoins';
import { dropImport, keepImport, keptImport } from './keptImports';
import { settled } from './settled';
import { openImportFile, type ImportSource } from './importFile';
import { dealFindings, type State } from './state';
import type { DispatchOptions, Store } from './store';

export const issuesListTitle = (name: string) => name.replace(/\.[A-Za-z0-9]{2,5}$/, '');

export interface ReadIssuesList {
  doc: DocumentRef;
  points: IssuePoint[];
}

/** Attach the list and read its points against all the deal's findings, including closed ones. */
export async function readIssuesList(
  store: Store, dealId: string, file: ImportSource, stillCurrent = () => true,
): Promise<Result<ReadIssuesList> | undefined> {
  const opened = await openImportFile(store, file);
  if (!opened.ok) return opened;
  const attached = await settled(() => store.services.docs.attach(dealId, opened.value));
  if (!stillCurrent()) return;
  if (!attached.ok) return attached;
  const ai = store.services.ai;
  if (!ai.issuesList) return fail(rejected('Issues list reading is unavailable'));
  const findings = dealFindings(store.get(), dealId).map(({ id, title, body }) => ({
    id, title, text: body.join('\n\n'),
  }));
  const doc = attached.value;
  const read = await settled(() => ai.issuesList!({ dealId, doc, findings, workstreams: WORKSTREAMS }));
  return read.ok ? ok({ doc, points: read.value.points }) : read;
}

/** A list pasted as text, read as a text file of its own (the way a file chosen is): the file's words are the paste. */
export function readPastedIssuesList(store: Store, dealId: string, text: string, stillCurrent = () => true) {
  const bytes = new TextEncoder().encode(text);
  const file = { name: 'Pasted issues list.txt', arrayBuffer: async () => bytes.buffer as ArrayBuffer };
  return readIssuesList(store, dealId, file, stillCurrent);
}

/** The preview uses ImportIssuesList's join rules, with the model's matches treated as proposals. */
export function reviewIssuesList(state: State, dealId: string, list: ReadIssuesList, kept: ReadonlySet<number>) {
  const { doc, points } = list;
  const { references, destinations } = issuesListReviewPlan(dealFindings(state, dealId), doc, points, kept);
  const shown = destinations.map((point) => point.shown);
  const goes = destinations.map((point) => point.goes);
  const raised = shown.flatMap((target, index) => target === undefined ? [] : [index]);
  const fresh = goes.flatMap((target, index) => target === undefined ? [index] : []);
  const input = points.map(({ n, text, title, workstream }, index) => ({
    n, text, title, workstream,
    ...(kept.has(index) ? { own: true } : references[index]),
  }));
  return { shown, goes, raised, fresh, input };
}

/** The issues list as it was left: the list as the model read it, and the points checked to keep separate */
export type IssuesListKept = {
  list: ReadIssuesList;
  kept: Set<number>;
};

function isKeptPoint(point: IssuePoint | undefined) {
  return !!point && typeof point.n === 'string' && typeof point.text === 'string' && typeof point.title === 'string'
    && typeof point.workstream === 'string';
}

/** What was kept, if it is still a whole issues list import; a damaged entry opens the import fresh. */
export function keptIssuesList(key: string): IssuesListKept | null {
  const kept = keptImport(key) as IssuesListKept | undefined;
  const doc = kept?.list?.doc;
  const readable = !!doc && typeof doc.docId === 'string' && typeof doc.doc === 'string'
    && Array.isArray(kept.list.points) && kept.kept instanceof Set && kept.list.points.every(isKeptPoint);
  return readable ? kept : null;
}

/** The paste typed into the box and not yet read, as it was kept; nothing if what was kept is not text (#1229). */
export function keptIssuesPaste(key: string): string {
  const paste = keptImport(key)?.paste;
  return typeof paste === 'string' ? paste : '';
}

/**
 * Keeps the paste box as typed, so closing or a reload loses none of it (#1229). Nothing is written for an empty box
 * unless one was kept; opened past a kept import it could not show (`fresh`), that one is left until something is
 * typed.
 */
export function keepIssuesPaste(key: string, paste: string, fresh: boolean) {
  if (paste.trim() || (!fresh && keptIssuesPaste(key))) keepImport(key, { paste });
}

/** What Import sends for the list: the points as reviewed (reviewIssuesList's input). */
export interface IssuesListSubmission {
  dealId: string;
  list: ReadIssuesList;
  points: ReturnType<typeof reviewIssuesList>['input'];
}

/** Dispatches the import of a list's reviewed points; the window and the issues list action both import this way. */
export function importIssuesList(
  store: Store, { dealId, list, points }: IssuesListSubmission, admit?: DispatchOptions['admit'],
) {
  const input = { dealId, doc: list.doc.docId, list: list.doc.doc, points };
  const idempotencyKey = `issues-${dealId}-${list.doc.docId}`;
  return store.dispatch(ImportIssuesList, input, { idempotencyKey, admit });
}

/**
 * Imports the list. The kept list is let go first, so a reload while it runs never offers it again; a failure keeps
 * it again as it is then (`now`), not as Import found it. A paste typed and not read is kept again with it (#1229).
 */
export async function submitIssuesList(
  store: Store, key: string, submission: IssuesListSubmission, now: () => IssuesListKept | null,
  live = () => true,
) {
  const paste = keptIssuesPaste(key);
  dropImport(key);
  const stillReviewed = issuesImportAdmission(store, submission);
  const admit = () => live() ? stillReviewed() : fail(notFound('The import is no longer available'));
  const result = await importIssuesList(store, submission, admit);
  const keptNow = result.ok ? null : now();
  // #1739: A failed submission cannot restore its review over a replacement kept while the write ran.
  if (keptNow && !keptImport(key)) keepImport(key, paste ? { ...keptNow, paste } : keptNow);
  return result;
}

// #1739: A command waiting for its finding targets must still see the same destinations when it can write.
function issuesImportAdmission(store: Store, { dealId, list, points }: IssuesListSubmission) {
  const destinations = () => issuesListDestinations(dealFindings(store.get(), dealId), list.doc, points)
    .map(({ goes }) => typeof goes === 'number' ? goes : goes?.id);
  const shown = destinations();
  return () => sameContent(shown, destinations()) ? undefined
    : fail(rejected('The findings on this list changed. Review the current preview before importing.'));
}

/** A finding's points by list, as each list's file is its own list: two saved under one name get a heading each. */
export function pointsByList(marks: ListPoint[]): { title: string; points: ListPoint[] }[] {
  const docs = [...new Set(marks.map((mark) => mark.doc))];
  return docs.map((doc) => {
    const points = marks.filter((mark) => mark.doc === doc);
    return { title: issuesListTitle(points[0].list), points };
  });
}
