/** Fit citations to documents still present at the point of use. */
import { cited, keepsCitationSeparator, type Cited as CitedValue, type Piece } from '../domain/citedValue';
import type { RiskGroup } from '../domain/memo';
import type { Seen } from './ownReads';
import type { Cited, FitAnswer, FittedAnswer, Sent } from './agentKit';
import { presentSources, sourceKey, type ConfirmPresent, type MissingSource } from './presentSources';
import type { Source } from '../domain/model';
import { markerPieces, renderCited } from '../domain/cite';

interface CitationPort {
  fit: FitAnswer;
  quotes: (...args: Parameters<FitAnswer>) => Promise<FittedAnswer>;
  resolve: (citation: Cited, sent: Sent[]) => Sent | undefined;
  confirm?: ConfirmPresent;
  missing: MissingSource;
}

/** Resolve once against the original attachment set, so a duplicate name cannot replace a missing source. */
export function presentCitations(port: CitationPort) {
  return async (...args: Parameters<FitAnswer>): Promise<FittedAnswer> => {
    const fitted = await port.quotes(...args);
    if (!port.confirm || !fitted.sources.length) return fitted;
    const [text, cited, sent, options] = args;
    const used = fitted.sources.flatMap((source) => {
      const doc = sent.find(({ dealId, rec }) =>
        rec.docId === source.docId && (!source.dealId || source.dealId === dealId));
      return doc ? [doc] : [];
    });
    const missing = new Map<string, string>();
    await presentSources(port.confirm, used, (doc, reason) => {
      port.missing(doc, reason);
      missing.set(sourceKey(doc.dealId, doc.rec.docId), reason);
    });
    if (!missing.size) return fitted;
    const remaining = Array.isArray(cited) ? cited.map((citation) => {
      const doc = citation && port.resolve(citation, sent);
      return doc && missing.has(sourceKey(doc.dealId, doc.rec.docId)) ? {} : citation;
    }) : cited;
    const accepted = port.fit(text, remaining, sent, options);
    const sources = fitted.sources.filter((source) =>
      !missing.has(sourceKey(source.dealId ?? sent[0]?.dealId ?? '', source.docId)));
    return { ...accepted, sources, missing: [...missing.values()] };
  };
}

/** A carried citation is accepted at the moment it is copied into a new result or record. */
export async function checkPlacedSources(
  confirm: ConfirmPresent | undefined, dealId: string, sources: readonly Pick<Source, 'docId' | 'dealId'>[],
  missing: CitationPort['missing'],
): Promise<ReadonlySet<string>> {
  const gone = new Set<string>();
  await presentSources(confirm, sources.map((source) => ({
    dealId: source.dealId ?? dealId, rec: source,
  })), (doc, reason) => {
    missing(doc, reason);
    gone.add(sourceKey(doc.dealId, doc.rec.docId));
  });
  return gone;
}

function placedSourceMap(dealId: string, sources: Source[], gone: ReadonlySet<string>) {
  const keep = new Map<number, number>();
  const present = sources.filter((source, index) => {
    if (gone.has(sourceKey(source.dealId ?? dealId, source.docId))) return false;
    keep.set(index + 1, keep.size + 1);
    return true;
  });
  return { keep, present };
}

export function presentPlacedModelText(
  dealId: string, body: string[], sources: Source[], gone: ReadonlySet<string>,
): { body: string[]; sources: Source[] } {
  if (!gone.size) return { body, sources };
  const { keep, present } = placedSourceMap(dealId, sources, gone);
  if (keep.size === sources.length) return { body, sources };
  if (!present.length) return { body: [], sources: present };
  return {
    body: body.map((paragraph) => renumberPlacedMarkers(paragraph, sources.length, keep)),
    sources: present,
  };
}

function renumberPlacedMarkers(paragraph: string, count: number, keep: ReadonlyMap<number, number>): string {
  const pieces = markerPieces(paragraph, count, true);
  let written = '';
  for (const [position, { text, ref }] of pieces.entries()) {
    if (ref === undefined) {
      written += text;
      continue;
    }
    const index = keep.get(ref);
    if (index !== undefined) {
      written += renderCited([{ cite: index }]);
      continue;
    }
    // Remove only the space left by a deleted marker, never existing spacing elsewhere in the prose.
    const next = pieces[position + 1]?.text;
    if (!keepsCitationSeparator(next)) written = written.trimEnd();
  }
  return written;
}

function remapParagraph(paragraph: CitedValue, keep: ReadonlyMap<number, number>): CitedValue {
  if (typeof paragraph === 'string') return paragraph;
  return cited(paragraph.flatMap((part): Piece[] => {
    if (typeof part === 'string') return [part];
    if ('absent' in part) return [part];
    const index = keep.get(part.cite);
    if (index === undefined) return [];
    return [index === part.cite ? part : { cite: index, before: part.before }];
  }));
}

export function presentPlacedPieces(
  dealId: string, body: CitedValue[], sources: Source[], gone: ReadonlySet<string>,
): { body: CitedValue[]; sources: Source[] } {
  if (!gone.size) return { body, sources };
  const { keep, present } = placedSourceMap(dealId, sources, gone);
  if (keep.size === sources.length) return { body, sources };
  return { body: body.map((paragraph) => remapParagraph(paragraph, keep)), sources: present };
}

/** Project copies for new outputs without changing the saved findings (#417). */
export function presentFindingCopies<F extends { body: CitedValue[]; sources: Source[] }>(
  dealId: string, findings: F[], gone: ReadonlySet<string>,
): F[] {
  if (!gone.size) return findings;
  return findings.map((finding) =>
    ({ ...finding, ...presentPlacedPieces(dealId, finding.body, finding.sources, gone) }));
}

/** Recheck staged write-ups after the summary. A risk group keeps no write-up without a source (#417, #810). */
export async function memoWithPresentSources<M extends { risks?: RiskGroup[] }>(
  confirm: ConfirmPresent | undefined, missing: MissingSource, dealId: string, memo: M,
): Promise<M> {
  const gone = await checkPlacedSources(
    confirm, dealId, (memo.risks ?? []).flatMap((risk) => risk.sources ?? []), missing,
  );
  const risks = memo.risks?.map((risk) => risk.body && risk.sources
    ? { ...risk, ...presentPlacedModelText(dealId, risk.body, risk.sources, gone) } : risk);
  return { ...memo, risks };
}

export async function acceptChecklistSources(
  confirm: ConfirmPresent | undefined, missing: MissingSource, dealId: string, item: Seen,
): Promise<Seen> {
  if (item.kind !== 'ok' && item.kind !== 'finding') return item;
  const removed: string[] = [];
  const sources = item.kind === 'ok' ? item.where : item.sources;
  const gone = await checkPlacedSources(confirm, dealId, sources, (doc, reason) => {
    missing(doc, reason);
    removed.push(reason);
  });
  if (!gone.size) return item;
  const reason = removed.join(' ');
  return checklistWithPresentSources(dealId, item, gone) ?? { kind: 'weak', away: true, why: reason, reason };
}

function checklistWithPresentSources(
  dealId: string, item: Extract<Seen, { kind: 'ok' | 'finding' }>, gone: ReadonlySet<string>,
): Seen | undefined {
  if (item.kind === 'ok') {
    const where = item.where.filter(({ dealId: scope, docId }) => !gone.has(sourceKey(scope ?? dealId, docId)));
    return where.length ? { ...item, where } : undefined;
  }
  const kept = presentPlacedModelText(dealId, item.body, item.sources, gone);
  return kept.sources.length ? { ...item, ...kept } : undefined;
}
