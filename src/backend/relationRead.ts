import { createHash } from 'node:crypto';
import { control } from '../control';
import { noted } from '../ports/errorNotes';
import { asRecord } from './documentData';
import type { DocPlace, DocRecord, DocumentRelations } from './documents';
import type { LinkRead } from './familyLinks';
import { relationPrompt } from './fencedPrompts';
import { isObject } from './lenient';
import { isCutOff, isTooLong, tokensOf } from './limits';

const placeEvidence = ({ folder, rel, name, times }: DocPlace) =>
  ({ folder, rel, name, times: times && Object.values(times) });

function manualEvidence({ link, inConflict }: LinkRead) {
  // A link's family key can be a document ID. Keep the link without showing a hidden handle.
  const family = link.family === null ? null : createHash('sha256').update(link.family).digest('hex');
  return { mode: link.mode, family, current: link.current, inConflict };
}

export function relationEvidence(record: DocRecord, link?: LinkRead): string {
  const { docId, copies, summary, keywords, stated, words, properties, pages, tracked, comments, notes } = record;
  const places = [record, ...(copies ?? [])].map(placeEvidence);
  const manual = link && manualEvidence(link);
  return asRecord(docId, JSON.stringify({
    places, summary, keywords, stated, words, properties, pages, tracked, comments, notes, manual,
  }));
}

function comparisonOf(raw: unknown, shown: ReadonlySet<string>): DocumentRelations['comparison'] {
  if (!isObject(raw)) return undefined;
  const { revised, original } = raw;
  const endpoint = (id: unknown) => id === null || typeof id === 'string';
  if (!endpoint(revised) || !endpoint(original)) return undefined;
  const known = (id: unknown) => typeof id === 'string' && shown.has(id) ? id : null;
  if (revised === original && revised !== null) return undefined;
  const clean = { revised: known(revised), original: known(original) };
  return clean.revised || clean.original || (revised === null && original === null) ? clean : undefined;
}

/** Null means unusable, never a negative proposal. */
export function checkedRelations(raw: unknown, shown: ReadonlySet<string>): DocumentRelations | null {
  if (!isObject(raw) || typeof raw.reason !== 'string' || !Array.isArray(raw.same)) return null;
  if (!raw.same.every((id) => typeof id === 'string')) return null;
  const same = [...new Set<string>(raw.same.filter((id) => shown.has(id)))];
  const comparison = raw.comparison === null ? undefined : comparisonOf(raw.comparison, shown);
  if (raw.comparison !== null && !comparison) return null;
  if (!same.length && !comparison && raw.same.length) return null;
  return { same, ...(comparison ? { comparison } : {}), reason: raw.reason };
}

type Proposal = DocumentRelations & { candidates: string[] };

type Row = { id: string; text: string };
interface Reader {
  input: number;
  output: number;
  system: string;
  refresh(ids: string[]): { subject: string; rows: Row[] } | undefined;
  ask(prompt: string, shown: ReadonlySet<string>): Promise<DocumentRelations>;
}

/** Charge the complete subject and prompt and reserve output for IDs plus the reason. */
function* relationParts(subject: string, rows: Row[], reader: Reader): Generator<Row[]> {
  const share = control.limits.partShare / 100;
  const inputRoom = reader.input * share - tokensOf(reader.system + relationPrompt(subject, []));
  const longest = longestCandidateId(rows);
  const outputRoom = reader.output * share - tokensOf(JSON.stringify({
    same: [], comparison: { revised: longest, original: longest }, reason: '',
  }));
  let part: Row[] = [];
  let input = 0;
  let output = 0;
  for (const row of rows) {
    const addedInput = tokensOf(row.text + '\n');
    const addedOutput = tokensOf(JSON.stringify(row.id) + ',');
    if (part.length && (input + addedInput > inputRoom || output + addedOutput > outputRoom)) {
      yield part;
      part = [];
      input = 0;
      output = 0;
    }
    part.push(row);
    input += addedInput;
    output += addedOutput;
  }
  yield part;
}

function longestCandidateId(rows: Row[]): string {
  return rows.reduce((longest, { id }) => id.length > longest.length ? id : longest, '');
}

/** Like inParts, a refused request is asked again smaller. A single row is never shortened. */
async function* readPart(part: Row[], reader: Reader): AsyncGenerator<Proposal> {
  const fresh = reader.refresh(part.map(({ id }) => id));
  if (!fresh || (part.length && !fresh.rows.length)) return;
  const { subject, rows } = fresh;
  const candidates = rows.map(({ id }) => id);
  let result: DocumentRelations;
  try {
    result = await reader.ask(relationPrompt(subject, rows.map(({ text }) => text)),
      new Set(candidates));
  } catch (error) {
    if (rows.length < 2 || (!isTooLong(error) && !isCutOff(error))) throw error;
    const middle = Math.ceil(rows.length / 2);
    yield* readPart(rows.slice(0, middle), reader);
    yield* readPart(rows.slice(middle), reader);
    return;
  }
  yield { ...result, candidates };
}

export async function readRelations(subject: string, rows: Row[], reader: Reader): Promise<Proposal[]> {
  const proposals: Proposal[] = [];
  for (const part of relationParts(subject, rows, reader)) {
    for await (const result of readPart(part, reader)) proposals.push(result);
  }
  if (!proposals.length && rows.length) {
    for await (const result of readPart([], reader)) proposals.push(result);
  }
  return proposals;
}

type Comparison = NonNullable<DocumentRelations['comparison']>;

// #434: keep the first validated answer for each side, without assigning one draft to both sides.
function mergeComparisonSide(current: Comparison, next: Comparison, side: keyof Comparison) {
  const kept = current[side];
  const offered = next[side];
  if (offered === null || offered === kept) return kept;
  const opposite = side === 'revised' ? current.original : current.revised;
  if (kept === null && offered !== opposite) return offered;
  const conflict = kept === null ? 'already kept on the opposite side' : `kept ${kept}`;
  noted(new Error(`Conflicting ${side} endpoint ${offered} (${conflict}).`), 'merging document relation batches');
  return kept;
}

function mergeComparison(current?: Comparison, next?: Comparison): Comparison | undefined {
  if (!current || !next) return current ?? next;
  return {
    revised: mergeComparisonSide(current, next, 'revised'),
    original: mergeComparisonSide(current, next, 'original'),
  };
}

export function mergeRelations(proposals: Proposal[], shown: ReadonlySet<string>) {
  const same = new Set<string>();
  const reasons: string[] = [];
  const candidates = new Set<string>();
  let comparison: DocumentRelations['comparison'];
  for (const proposal of proposals) {
    const checked = checkedRelations({ ...proposal, comparison: proposal.comparison ?? null }, shown);
    if (!checked) continue;
    for (const id of checked.same) same.add(id);
    comparison = mergeComparison(comparison, checked.comparison);
    reasons.push(checked.reason);
    for (const id of proposal.candidates) candidates.add(id);
  }
  if (!reasons.length) return undefined;
  return {
    same: [...same],
    ...(comparison ? { comparison } : {}),
    ...(same.size ? { candidates: [...candidates] } : {}),
    reason: reasons.join('\n'),
  };
}

export function relationIds(proposals: Proposal[]): string[] {
  const all = new Set<string>();
  for (const { same, comparison } of proposals) {
    for (const id of same) all.add(id);
    if (comparison?.revised) all.add(comparison.revised);
    if (comparison?.original) all.add(comparison.original);
  }
  return [...all];
}

interface ReadPort {
  records(dealId: string): DocRecord[];
  candidates(dealId: string, subject: DocRecord): Promise<string[]>;
  links(dealId: string): LinkRead[] | null;
  confirmPresent?(dealId: string, ids: string[]): Promise<{ present: string[] }>;
  model(): Promise<string>;
  reader(model: string): Omit<Reader, 'refresh'>;
  stopped(): boolean;
}

function evidenceNow(port: ReadPort, dealId: string, subject: string, ids: string[]) {
  if (port.stopped()) return undefined;
  const records = new Map(port.records(dealId).map((record) => [record.docId, record]));
  const current = records.get(subject);
  if (!current) return undefined;
  const links = new Map((port.links(dealId) ?? []).map((read) => [read.link.docId, read]));
  const evidence = (record: DocRecord) => relationEvidence(record, links.get(record.docId));
  const rows = ids.flatMap((id) => {
    const record = records.get(id);
    return record ? [{ id, text: evidence(record) }] : [];
  });
  return { subject: evidence(current), rows };
}

async function currentProposal(port: ReadPort, dealId: string, subject: string, proposals: Proposal[]) {
  const ids = [subject, ...relationIds(proposals)];
  const present = await port.confirmPresent?.(dealId, ids);
  const live = new Set(port.records(dealId).map(({ docId }) => docId));
  const shown = new Set((present?.present ?? ids).filter((id) => id !== subject && live.has(id)));
  if (!live.has(subject) || (present && !present.present.includes(subject))) return undefined;
  const proposal = mergeRelations(proposals, shown);
  if (!proposal) throw new Error('The documents named by the relation reply are no longer visible.');
  return proposal;
}

export function documentRelationRead(port: ReadPort) {
  return async (dealId: string, subject: DocRecord): Promise<DocumentRelations | undefined> => {
    const model = await port.model();
    const ids = await port.candidates(dealId, subject);
    const refresh = (ids: string[]) => evidenceNow(port, dealId, subject.docId, ids);
    const batch = refresh(ids);
    if (!batch) return undefined;
    const proposals = await readRelations(batch.subject, batch.rows, { ...port.reader(model), refresh });
    return proposals.length ? currentProposal(port, dealId, subject.docId, proposals) : undefined;
  };
}
