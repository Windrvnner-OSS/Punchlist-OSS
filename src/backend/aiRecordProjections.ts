import { createHash } from 'node:crypto';
import { CitedInput, plainCited } from '../domain/citedValue';
import type { Finding, Question } from '../domain/model';
import { resultValue } from '../domain/result';
import { oneLine } from '../domain/whitespace';
import type { Loaded, Repository } from '../ports';
import { noted } from '../ports/errorNotes';
import { asRecords } from './documentData';
import type { highlightsPrompt } from './fencedPrompts';
import { responseHeader } from './qaRow';

/** a finding as the checks see it; `closed`: a person closed it, and documents may bring that into question */
export type Raised = Pick<Finding, 'id' | 'rev' | 'title' | 'body' | 'sources'>
  & { origin: Finding['origin'] | undefined; closed?: true };
/** the stored fields of a finding that a sweep reads (#1739) */
type FindingData = Pick<Finding, 'id' | 'title'>
  & Partial<Pick<Finding, 'body' | 'sources' | 'status' | 'origin'>>;

/** Project stored finding fields for a sweep or response check. */
function raisedFinding(finding: FindingData, rev: number): Raised {
  const { id, title, origin, body = [], sources = [] } = finding;
  const closed = finding.status === 'closed' ? { closed: true as const } : {};
  return { id, rev, title, origin, body, sources, ...closed };
}

/** A stored question as read by a finding check. */
export type Asked = Pick<Parameters<typeof responseHeader>[0], 'id' | 'provenance'> & Partial<
  Pick<Question, 'n' | 'text' | 'response' | 'respondedBy' | 'responded' | 'linkedFinding'>
>;

/** Fingerprint the plain response already considered by a finding check. */
export const saidOf = (q: Asked) =>
  createHash('sha256').update(oneLine(plainCited(q.response))).digest('hex').slice(0, 16);
/** the questions with their responses, each labeled by its id, never its number (#1105) */
export const responseLines = (qs: Asked[]) => asRecords(qs.map((q) => ({
  id: q.id, text: `${oneLine(String(q.text ?? ''))}\n${responseHeader(q)}: ${oneLine(plainCited(q.response))}`,
})));

/** A deal's answered questions, by number, for a deal whose findings were already read. */
export async function answeredQuestions(repo: Repository, dealId: string): Promise<Asked[]> {
  const rows = resultValue(await repo.list('question', dealId));
  return rows.map((row) => ({ ...(row.envelope.data as Omit<Asked, 'id'>), id: row.id }))
    .filter((question) => !!plainCited(question.response).trim()).sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
}

/** a response already given on the deal, to a question that reads like the one being drafted for */
type AlikeQuestion = Pick<Question, 'id'> & Partial<Pick<Question,
  'n' | 'text' | 'response' | 'askedBy' | 'status' | 'provenance'>>;
export type Reusable = AlikeQuestion & Required<Pick<Question, 'n' | 'text' | 'response'>>;
/** the questions a draft may reuse: others a person marked Answered or Closed, each with its response */
export async function reusableQuestions(
  repo: Repository, dealId: string, questionId: string,
): Promise<Reusable[]> {
  const rows = resultValue(await (repo.draftAnswerCandidates?.(dealId) ?? repo.list('question', dealId)));
  const questions = rows.map((row) => row.envelope.data as AlikeQuestion);
  return questions.filter((q): q is Reusable =>
    q.id !== questionId && !!q.text?.trim() && !!plainCited(q.response).trim() && typeof q.n === 'number'
    && (q.status === 'answered' || q.status === 'closed'));
}

/** A plain earlier response that the drafting model can reuse. */
export type Alike = { id: string; n: number; text: string; response: string; by: string; ai: boolean };

/** A synced paragraph outside the citation schema stays visible without changing the stored record. */
function searchableParagraph(paragraph: unknown): string {
  if (typeof paragraph === 'string') return paragraph;
  const parsed = CitedInput.safeParse(paragraph);
  if (parsed.success) return plainCited(parsed.data);
  noted(parsed.error, 'reading a synced finding paragraph for search');
  return JSON.stringify(paragraph) ?? String(paragraph);
}

/** Project stored finding detail into the plain text searched by the chat agent. */
export function searchFinding(finding: Finding) {
  return {
    id: finding.id, title: String(finding.title ?? ''), status: String(finding.status ?? 'open'),
    body: (finding.body ?? []).map(searchableParagraph),
  };
}

type Highlight = Parameters<typeof highlightsPrompt>[0][number] & Pick<Finding, 'status'>;

/** Read the open findings and their revisions for the deal brief. */
export function openHighlights(rows: Loaded[]) {
  return rows.map(({ rev, envelope }) => ({ ...(envelope.data as Highlight), rev }))
    .filter((finding) => finding.status === 'open');
}

/** Present the earlier response verbatim, without its attached citations. */
export function reusableResponse(question: Reusable): Alike {
  return {
    id: question.id, n: question.n, text: question.text, response: plainCited(question.response),
    by: (question.askedBy ?? '').trim(), ai: question.provenance?.origin === 'ai',
  };
}

/** Project the sweep's open and closed findings, preserving record order in each group. */
export function findingsForSweep(rows: Loaded[]) {
  const raised = rows.map(({ rev, envelope }) => raisedFinding(envelope.data as FindingData, rev));
  return {
    findings: raised.filter((finding) => !finding.closed),
    closed: raised.filter((finding) => finding.closed),
  };
}

/** Project the open findings eligible to be checked against question responses. */
export function openFindingsForResponses(rows: Loaded[], only?: string[]): Raised[] {
  return rows.map((row) => ({ ...(row.envelope.data as FindingData), rev: row.rev }))
    .filter((finding) => (finding.status ?? 'open') === 'open' && (!only || only.includes(finding.id)))
    .map((finding) => raisedFinding(finding, finding.rev));
}


/** Read finding paragraphs as a single prompt passage, without attached citations. */
export function plainFindingDetail(finding: Pick<Finding, 'body'>): string {
  return finding.body.map(plainCited).join(' ');
}
