import type { Cited, FittedAnswer, Sent } from './agentKit';
import { presentSources, sourceKey, type ConfirmPresent, type SourceRef } from './presentSources';
import type { Source } from '../domain/model';
import { markerPieces } from '../domain/cite';

type Fit = (text: string, cited: Cited[] | undefined, sent: Sent[], withDeal: boolean, once?: boolean) => FittedAnswer;

interface CitationPort {
  fit: Fit;
  quotes: (...args: Parameters<Fit>) => Promise<FittedAnswer>;
  resolve: (citation: Cited, sent: Sent[]) => Sent | undefined;
  confirm?: ConfirmPresent;
  missing: (doc: SourceRef, reason: string) => void;
}

/** Resolve once against the original attachment set, so a duplicate name cannot replace a missing source. */
export function presentCitations(port: CitationPort) {
  return async (...args: Parameters<Fit>): Promise<FittedAnswer> => {
    const fitted = await port.quotes(...args);
    if (!port.confirm || !fitted.sources.length) return fitted;
    const [text, cited, sent, withDeal, once] = args;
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
    const accepted = port.fit(text, remaining, sent, withDeal, once);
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

export function presentPlacedText(
  dealId: string, body: string[], sources: Source[], gone: ReadonlySet<string>,
): { body: string[]; sources: Source[] } {
  if (!gone.size) return { body, sources };
  const keep = new Map<number, number>();
  const present = sources.filter((source, index) => {
    if (gone.has(sourceKey(source.dealId ?? dealId, source.docId))) return false;
    keep.set(index + 1, keep.size + 1);
    return true;
  });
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
      written += `[${index}]`;
      continue;
    }
    // Remove only the space left by a deleted marker, never existing spacing elsewhere in the prose.
    const next = pieces[position + 1]?.text;
    if (!next || /^[\s.,;!?]/.test(next)) written = written.trimEnd();
  }
  return written;
}
