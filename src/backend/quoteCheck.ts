/**
 * Confirming the quotes of cited sources: a source's quote is confirmed when it appears, exactly as written, in the
 * text of the page or cell the source names (`findQuote`). A quote that is not found, a page that cannot be read just
 * now, a source with no quote and a blackline's reading all stay unflagged: nothing is dropped, changed or hidden.
 */
import { findQuote } from '../domain/cite';
import type { Source } from '../domain/model';
import type { Cited, Sent } from './agentKit';

/** how a page's or cell's text is read (`AiDocs.pageText`) */
export type PageText = (dealId: string, docId: string, loc: string) => Promise<string | null>;

/** The quote of a stored place, and whether it was confirmed, as fields to spread into a copy of it. */
export const quoteFields = (place: { quote?: string; quoteConfirmed?: true }) => ({
  ...(place.quote ? { quote: place.quote } : {}),
  ...(place.quoteConfirmed ? { quoteConfirmed: true as const } : {}),
});

/** a citation-keeping function (`fit` in ai.ts): the text and the sources it stands behind */
type Fit = (text: string, cited: Cited[] | undefined, sent: Sent[], withDeal: boolean, once?: boolean) =>
  { text: string; sources: Source[] };

/** `fit`, then each source's quote confirmed on its cited page or cell; the sources stay as `fit` kept them */
export const confirming = (fit: Fit, pageText?: PageText) =>
  async (...args: Parameters<Fit>): Promise<ReturnType<Fit>> => {
    const fitted = fit(...args);
    const [, , sent] = args;
    return { text: fitted.text, sources: await confirmQuotes(fitted.sources, sent[0]?.dealId ?? '', pageText) };
  };

/** A satisfied item's stored places that are still among the deal's documents, each with its document's name. */
export function placesNamed(
  where: { docId: string; loc: string; quote?: string; quoteConfirmed?: true }[],
  names: Map<string, string>,
) {
  return where
    .filter((x) => names.has(x.docId))
    .map((x) => ({ doc: names.get(x.docId)!, docId: x.docId, loc: x.loc, ...quoteFields(x) }));
}

/** The sources, each whose quote is found on its cited page or cell flagged `quoteConfirmed`. A page is read once. */
export async function confirmQuotes(sources: Source[], dealId: string, pageText?: PageText): Promise<Source[]> {
  if (!pageText) return sources;
  const texts = new Map<string, Promise<string | null>>();
  const textOf = (source: Source) => {
    const deal = source.dealId ?? dealId;
    const key = `${deal}|${source.docId}|${source.loc}`;
    if (!texts.has(key)) texts.set(key, pageText(deal, source.docId, source.loc).catch(() => null));
    return texts.get(key)!;
  };
  const checked: Source[] = [];
  for (const source of sources) {
    const text = source.quote && !source.reading ? await textOf(source) : null;
    const found = text !== null && !!source.quote && findQuote(text, source.quote);
    checked.push(found ? { ...source, quoteConfirmed: true } : source);
  }
  return checked;
}
