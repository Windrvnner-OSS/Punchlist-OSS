import { WORKSTREAMS, type ListPoint } from '../domain/model';
import { fail, ok, rejected, type Result } from '../domain/result';
import type { DocumentRef, IssuePoint } from '../ports';
import { ImportIssuesList } from './commands/issuesList';
import { issuesListDestinations, issuesListReviewPlan } from './issuesListJoins';
import { sha256Bytes } from '../domain/checklist';
import { docIdFor } from '../domain/documentId';
import { sameContent } from '../domain/versions';
import { conflictFor } from './recordBuckets';
import { settled } from './settled';
import { openImportFile, type ImportSource } from './importFile';
import { dealFindings, type State } from './state';
import type { Store } from './store';

export const issuesListTitle = (name: string) => name.replace(/\.[A-Za-z0-9]{2,5}$/, '');

export interface ReadIssuesList {
  doc: DocumentRef;
  points: IssuePoint[];
}

/** Attach the list and read its points against all the deal's findings, including closed ones. */
export async function readIssuesList(
  store: Store, dealId: string, file: ImportSource,
): Promise<Result<ReadIssuesList>> {
  const opened = await openImportFile(store, file);
  if (!opened.ok) return opened;
  const attached = await settled(() => store.services.docs.attach(dealId, opened.value));
  if (!attached.ok) return attached;
  return readPoints(store, dealId, attached.value);
}

/** Read the source without attaching it or changing the deal (#1739). */
export async function previewIssuesSource(store: Store, dealId: string, source: ImportSource) {
  const opened = await openImportFile(store, source);
  if (!opened.ok) return opened;
  const { bytes, name } = opened.value;
  const doc = { doc: name, docId: docIdFor(sha256Bytes(bytes)) };
  const read = await readPoints(store, dealId, doc, bytes);
  return read.ok ? ok({ ...read.value, file: opened.value }) : read;
}

async function readPoints(store: Store, dealId: string, doc: DocumentRef, bytes?: Uint8Array) {
  const ai = store.services.ai;
  if (!ai.issuesList) return fail(rejected('Issues list reading is unavailable'));
  const findings = dealFindings(store.get(), dealId).map(({ id, title, body }) => ({
    id, title, text: body.join('\n\n'),
  }));
  const read = await settled(() => ai.issuesList!({
    dealId, doc, findings, workstreams: WORKSTREAMS, ...(bytes ? { bytes } : {}),
  }));
  return read.ok ? ok({ doc, points: read.value.points }) : read;
}

/** A list pasted as text, read as a text file of its own (the way a file chosen is): the file's words are the paste. */
export function readPastedIssuesList(store: Store, dealId: string, text: string) {
  return readIssuesList(store, dealId, pastedIssuesSource(text));
}

export function pastedIssuesSource(text: string) {
  const bytes = new TextEncoder().encode(text);
  return { name: 'Pasted issues list.txt', arrayBuffer: async () => bytes.buffer };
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

/** What Import sends for the list: the points as reviewed (reviewIssuesList's input). */
export interface IssuesListSubmission {
  dealId: string;
  list: ReadIssuesList;
  points: ReturnType<typeof reviewIssuesList>['input'];
}

/** #1739: A queued import must still see the same destinations when it can write. */
export function importIssuesList(store: Store, { dealId, list, points }: IssuesListSubmission) {
  const input = { dealId, doc: list.doc.docId, list: list.doc.doc, points };
  const admit = issuesImportAdmission(store, { dealId, list, points });
  const idempotencyKey = `issues-${dealId}-${list.doc.docId}`;
  return store.dispatch(ImportIssuesList, input, { admit, idempotencyKey });
}

function issuesImportAdmission(store: Store, { dealId, list, points }: IssuesListSubmission) {
  const destinations = () => issuesListDestinations(dealFindings(store.get(), dealId), list.doc, points)
    .map(({ goes }) => typeof goes === 'number' ? goes : goes?.id);
  const shown = destinations();
  return () => sameContent(shown, destinations()) ? undefined
    : fail(rejected('The findings on this list changed. Review the current preview before importing.'));
}

export function issuePointWaits(state: State, findingId?: string) {
  return findingId !== undefined && !!conflictFor(state, findingId);
}

/** List numbers are the positions in the same ordered list shown by Findings and preview (#1739). */
export function numberedIssuesLists(findings: ReturnType<typeof dealFindings>, candidate?: DocumentRef) {
  const names = new Map<string, string>();
  for (const finding of findings) {
    for (const mark of finding.onLists ?? []) names.set(mark.doc, mark.list);
  }
  if (candidate && !names.has(candidate.docId)) names.set(candidate.docId, candidate.doc);
  return [...names].sort(([first], [second]) => first.localeCompare(second))
    .map(([doc, name], at) => ({ doc, name, number: at + 1 }));
}

/** A finding's points by list, as each list's file is its own list: two saved under one name get a heading each. */
export function pointsByList(marks: ListPoint[]): { title: string; points: ListPoint[] }[] {
  const docs = [...new Set(marks.map((mark) => mark.doc))];
  return docs.map((doc) => {
    const points = marks.filter((mark) => mark.doc === doc);
    return { title: issuesListTitle(points[0].list), points };
  });
}
