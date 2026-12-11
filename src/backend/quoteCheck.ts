/** Check citations by document kind while preserving their original quoted text. */
import { markerProblem, findQuote, keepsPlaces } from '../domain/cite';
import { cellPlace } from '../domain/sheets';
import type { Source } from '../domain/model';
import { control } from '../control';
import { asData } from './documentData';
import type { FitAnswer, FittedAnswer } from './agentKit';
import { list, PARAGRAPH_SEAM, prose } from './lenient';
import { readUnits, unitProblems } from './citationUnits';
import { usesWordQuoteText, WORD_XML } from './officeText';
import { noted } from '../ports/errorNotes';

/** How a citation’s document, page, or cell text is read (`AiDocs.pageText`). */
type PageText = (dealId: string, docId: string, loc: string) => Promise<string | null>;

/** Told of each failed try to read a citation's page, with the error that try ended with. */
type ReadFailed = (source: Source, error: unknown) => void;

/** The quote of a stored place, and whether it was confirmed, as fields to spread into a copy of it. */
export const quoteFields = (
  place: Pick<Source, 'quote' | 'quoteConfirmed' | 'quoteUnconfirmed' | 'quoteUnchecked'>,
) => ({
  ...(place.quote ? { quote: place.quote } : {}),
  ...(place.quoteConfirmed ? { quoteConfirmed: true as const } : {}),
  ...(place.quoteUnconfirmed ? { quoteUnconfirmed: true as const } : {}),
  ...(place.quoteUnchecked ? { quoteUnchecked: true as const } : {}),
});

/** `fit`, then each source's quote confirmed on its cited page or cell; the sources stay as `fit` kept them */
export const confirming = (fit: FitAnswer, pageText?: PageText, unread?: ReadFailed) =>
  async (...args: Parameters<FitAnswer>): Promise<ReturnType<FitAnswer>> => {
    const fitted = fit(...args);
    const [, , sent] = args;
    return { ...fitted, sources: await confirmQuotes(fitted.sources, sent[0]?.dealId ?? '', pageText, unread) };
  };

/** Explain what the model needs to correct, using the sources already checked by fit. */
export type CheckedSources = Pick<FittedAnswer, 'sources' | 'unplaced' | 'invalid' | 'sourceRefs'>;

export function answerProblem(
  reply: Record<string, unknown> | null, key: string, fitted: CheckedSources, idsOnly = false,
): string | null {
  const { sources, unplaced = [], invalid = [], sourceRefs } = fitted;
  const count = list(reply?.sources).length;
  const read = reply && !(idsOnly && typeof reply[key] === 'string') && readUnits(reply[key], key);
  const byOriginalRef = sourceRefs
    ? Array.from({ length: count }, (_, index) =>
      sources[(sourceRefs.get(index + 1) ?? 0) - 1])
    : sources;
  const problems = read ? read.problems.concat(unitProblems(read.units, byOriginalRef, key)) : [];
  sources.forEach((source, index) => {
    if (!source.quoteUnconfirmed) return;
    const why = source.quote?.trim() ? 'has a quote that could not be matched' : 'needs a quote';
    const place = asData(`${source.doc}, ${source.loc}`);
    problems.push(`Source ${index + 1} (\n${place}\n) ${why}.`);
  });
  for (const position of unplaced) problems.push(`Source ${position} needs a valid document and page or cell.`);
  for (const ref of invalid) problems.push(markerProblem(ref));
  return problems.join(' ') || null;
}

export type CitationCheck = (reply: Record<string, unknown>) => Promise<{
  problem: string | null;
  usable: boolean;
}>;

/** Search and folder helpers can return passages, or explicitly say they found nothing. */
export async function checkPassageCitations(reply: Record<string, unknown>, fitted: FittedAnswer) {
  const foundNothing = Array.isArray(reply.text) && !reply.text.length
    && Array.isArray(reply.sources) && !reply.sources.length;
  return { problem: answerProblem(reply, 'text', fitted), usable: !!fitted.text.trim() || foundNothing };
}

/** A helper correction keeps each fitted passage and the places it cites. */
export function completePassages(fit: (reply: Record<string, unknown>) => Promise<FittedAnswer>) {
  const fitted = async (reply: Record<string, unknown>) => {
    const { text, sources } = await fit(reply);
    const paragraphs = prose(text.split(PARAGRAPH_SEAM));
    return { paragraphs, sources };
  };
  return async (original: Record<string, unknown>, corrected: Record<string, unknown>) =>
    keepsPlaces(await fitted(original), await fitted(corrected));
}

/** A satisfied item's stored places that are still among the deal's documents, each with its document's name. */
export function placesNamed(
  where: Omit<Source, 'doc'>[],
  names: ReadonlyMap<string, string>,
) {
  return where
    .filter((x) => names.has(x.docId))
    .map((x) => ({ doc: names.get(x.docId)!, docId: x.docId, loc: x.loc, ...quoteFields(x) }));
}

/** Under the Word quote decision, .doc and .rtf are confirm-only because the converter omits text. */
function marksQuoteMiss(source: Source): boolean {
  return WORD_XML.test(source.doc) || cellPlace(source.loc) !== null;
}

function withQuoteResult(source: Source, confirmed: boolean): Source {
  const { quoteConfirmed: _a, quoteUnconfirmed: _b, quoteUnchecked: _c, ...citation } = source;
  return confirmed ? { ...citation, quoteConfirmed: true } : { ...citation, quoteUnconfirmed: true };
}

/** A citation whose quote was neither matched nor missed: its page gave no text to compare it with. */
const unchecked = (source: Source): Source => {
  const { quoteConfirmed: _a, quoteUnconfirmed: _b, ...citation } = source;
  return { ...citation, quoteUnchecked: true };
};

/**
 * A page read that threw is asked again, up to `limits.aiRetries` times, `failed` being told of each try's error; the
 * last error is thrown (#2020).
 */
async function readAgain(read: () => Promise<string | null>, failed?: (error: unknown) => void) {
  for (let tried = 0; ; tried++) {
    try {
      return await read();
    } catch (error) {
      failed?.(error);
      if (tried >= control.limits.aiRetries) throw error;
    }
  }
}

/**
 * Check quote presence before matching the formats whose text is checked. A page that gives no text, because it cannot
 * be read or is not there, is neither a match nor a miss: its citation is marked `quoteUnchecked`, and `unread` is told
 * the error of each failed read, so a citation never checked is never mistaken for one checked and left alone.
 */
export async function confirmQuotes(
  sources: Source[], dealId: string, pageText?: PageText, unread?: ReadFailed,
): Promise<Source[]> {
  const texts = new Map<string, Promise<string | null>>();
  const textOf = (source: Source, read: PageText) => {
    const deal = source.dealId ?? dealId;
    // Keep a single read per Word document for this batch, even if its citations are interleaved.
    const place = usesWordQuoteText(source.doc) ? '' : source.loc;
    const key = `${deal}|${source.docId}|${place}`;
    if (!texts.has(key)) {
      const attempt = () => read(deal, source.docId, source.loc);
      // each try's error was told to `unread` as it happened, so the settled failure is only a page with no text
      texts.set(
        key,
        readAgain(attempt, (error) => unread?.(source, error)).catch((error) => {
          noted(error, 'reading a source again');
          return null;
        }),
      );
    }
    return texts.get(key)!;
  };
  const check = async (source: Source): Promise<Source> => {
    if (!source.quote?.trim()) return withQuoteResult(source, false);
    if (source.reading || !pageText || /\.(pdf|ppt[xm]?|ppsx?)$/i.test(source.doc)) return source;
    const text = await textOf(source, pageText);
    if (text === null) return unchecked(source);
    const found = findQuote(text, source.quote);
    return found || marksQuoteMiss(source) ? withQuoteResult(source, found) : source;
  };
  const checked: Source[] = [];
  for (const source of sources) checked.push(await check(source));
  return checked;
}
