/**
 * Confirming the quotes of cited sources: a source's quote is confirmed when it appears, exactly as written, in the
 * text of the page or cell the source names (`findQuote`). A quote that is not found, a page that cannot be read just
 * now, a source with no quote and a blackline's reading all stay unflagged: nothing is dropped, changed or hidden.
 */
import { findQuote } from '../domain/cite';
import type { Source } from '../domain/model';

/** how a page's or cell's text is read (`AiDocs.pageText`) */
export type PageText = (dealId: string, docId: string, loc: string) => Promise<string | null>;

/** The quote of a stored place, and whether it was confirmed, as fields to spread into a copy of it. */
export const quoteFields = (place: { quote?: string; quoteConfirmed?: true }) => ({
  ...(place.quote ? { quote: place.quote } : {}),
  ...(place.quoteConfirmed ? { quoteConfirmed: true as const } : {}),
});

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
