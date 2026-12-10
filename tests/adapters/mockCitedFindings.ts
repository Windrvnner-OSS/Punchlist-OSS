import { renderPieces } from '../../src/domain/cite';
import { cited, plainCited, type Cited } from '../../src/domain/citedValue';
import type { Finding, Source } from '../../src/domain/model';
import { nameCanon } from '../../src/domain/names';
import { workstreamLabel } from '../../src/domain/order';
import { fold, indexWords } from '../../src/domain/words';

type CitedFinding = Pick<Finding, 'id' | 'title' | 'status' | 'sources' | 'body' | 'workstream'>;

/** Assemble a mock risk in group order, shifting attached references to the combined source list. */
function mockRisk(these: CitedFinding[]) {
  const sources: Source[] = [];
  const body: string[] = [];
  for (const finding of these) {
    const offset = sources.length;
    sources.push(...(finding.sources ?? []));
    const first: Cited = (finding.body ?? [])
      .find((paragraph: Cited) => plainCited(paragraph).trim()) ?? finding.title;
    const shifted = typeof first === 'string' ? first : cited(first.map((part) =>
      typeof part !== 'string' && 'cite' in part && offset
        ? { cite: part.cite + offset, before: part.before } : part));
    body.push(renderPieces(shifted));
  }
  return { title: these[0].title, findings: these.map((f) => f.id), body, sources };
}

/** A mock draft needs a unique best match on the question's non-generic words. */
export function bestDraftFinding(findings: CitedFinding[], question: string) {
  // The best match, not the first: a finding must share a telling word with the question (words any diligence
  // question uses do not count) and must beat every other finding. Otherwise nothing is found, and nothing is
  // made up: the mock never claims a source it was not given.
  const generic = new Set([
    'signed', 'agreement', 'agreements', 'report', 'reports', 'adviser', 'advisor', 'ratio',
    'executed', 'please', 'confirm', 'provide', 'sponsor', 'project', 'document', 'documents',
    'information', 'memorandum', 'draft', 'final', 'between', 'under', 'which', 'there',
    'their', 'about', 'should', 'would', 'could', 'where', 'figure', 'level',
    'terms', 'sheet', 'facility', 'technical', 'question', 'response', 'details', 'provided',
    'whether',
  ].map(fold));
  const words = (t: string) => new Set(indexWords(t).filter((w) => !generic.has(w)));   // the index's words (#1220)
  const asked = words(question);
  const scored = findings.filter((f) => f.status === 'open' && (f.sources || []).length)
    .map((finding) => {
      const detail = (finding.body ?? []).map(plainCited).join(' ');
      const matching = [...words(`${finding.title} ${detail}`)].filter((word) => asked.has(word));
      return { finding, count: matching.length };
    }).sort((left, right) => right.count - left.count);
  const [best, runnerUp] = scored;
  if (!best || best.count <= (runnerUp?.count ?? 0)) return undefined;
  return best.finding;
}

/** Group mock risks by workstream and keep finding order within each group. */
export function mockRisks(fs: CitedFinding[]) {
  const label = (finding: { workstream: string }) => workstreamLabel(finding.workstream);
  const canon = nameCanon(fs.map(label));
  const groups = new Map<string, typeof fs>();
  for (const finding of fs) {
    const workstream = canon(label(finding));
    const group = groups.get(workstream);
    if (group) group.push(finding);
    else groups.set(workstream, [finding]);
  }
  return [...groups.values()].map(mockRisk);
}

/** The stand-in's comparison uses the blackline and its clean draft in that order. */
export function mockBlacklineAnswer(dealId: string, docId: (dealId: string, name: string) => string) {
  const clean = 'Credit agreement (draft 1).pdf';
  const blackline = 'Credit agreement (blackline).pdf';
  return {
    text: 'The blackline shows the lock-up moved from 1.20x to 1.25x. [^1] '
      + 'The clean draft sets it at 1.25x. [^2]',
    sources: [
      { doc: blackline, loc: 'p. 12', docId: docId(dealId, blackline), reading: true as const },
      { doc: clean, loc: 'p. 142', docId: docId(dealId, clean) },
    ],
  };
}
