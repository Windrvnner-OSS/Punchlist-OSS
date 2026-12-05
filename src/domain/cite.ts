import type { Source } from './model';

/**
 * Citation markers in generated text. A marker "[n]" refers to the nth source (1-based) and
 * supports the sentence it follows: "The draft sets 1.25x. [1] The term sheet has 1.30x. [2]".
 * A marker before the period ("…sets 1.25x [1].") means the same, and several markers in a
 * row all support that one sentence. A marker in mid-sentence supports the words since the
 * previous marker. Text with no marker after it is not cited.
 *
 * Only a number that names one of the sources is a marker. Any other bracketed number is
 * ordinary text and is left exactly as written: "[2019] App 12", "clause [4]", "[100] m",
 * and every bracket in text that has no sources at all.
 */
export interface CitedPart { text: string; refs: number[]; absent?: true }

// "approx. 1.25x", "cl. 27.3", "p. 6": a period after one of these does not end a sentence
const NUMBERED_CLAUSE = /(?:^|[\s(])cl\.\s+\d+\.$/i;
const ABBREV = /(?:^|[\s(])(?:approx|cl|cls|para|paras|p|pp|no|nos|art|arts|sec|s|ss|sch|fig|figs|app|vol|ch|pt|reg|r|rr|v|vs|cf|ca|c|e\.g|i\.e|etc|mr|mrs|ms|dr|ltd|inc|co|corp|plc|llc|llp|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.$/i;

/** Candidate boundaries share the display parser's abbreviation and lowercase rules.
 * A captured marker after punctuation explicitly ends the sentence.
 */
function* sentenceCuts(body: string, boundary: RegExp, numberedClauses = false): Generator<number> {
  for (const match of body.matchAll(boundary)) {
    const end = match.index + match[0].length;
    const next = body[end];
    if (!next || /[a-z]/.test(next)) continue;
    if (body[match.index] === '.' && !match[1]) {
      const prefix = body.slice(0, match.index + 1);
      if (ABBREV.test(prefix) || (numberedClauses && NUMBERED_CLAUSE.test(prefix))) continue;
    }
    yield end;
  }
}

/** A finding link in a brief, "{phrase|f_…}": the phrase is group 1 and the finding's id group 2. */
export const FINDING_LINKS = /\{([^|}]+)\|(f_[0-9A-Z]{26})\}/g;

/** Leading space belongs to the text before the last sentence, so a link never starts with a gap. */
function lastSentence(text: string): [string, string] {
  const lead = /^\s*/.exec(text)![0];
  const body = text.trim();
  const links = body.matchAll(FINDING_LINKS);
  let link = links.next().value;
  let cut = 0;
  for (const end of sentenceCuts(body, /[.;!?]["’”)\]]?\s+/g)) {
    // The whole link must stay together for the brief renderer.
    while (link && link.index + link[0].length <= end) link = links.next().value;
    if (!link || end <= link.index) cut = end;
  }
  return [body ? lead + body.slice(0, cut) : '', body.slice(cut)];
}

/** The same words with the citation markers taken out (for text that leaves the app: a response, a spreadsheet cell). */
export const withoutMarkers = (text: string, sourceCount: number): string => splitCited(text, sourceCount).map((p) => p.text).join('');

/** The marker spellings shared by cited text and draft sentence boundaries. */
export const CITATION_MARKER = String.raw`\[(?:\d+|absent)\]`;

export type Fitted = { paragraphs: string[]; sources: Source[] };

/** A correction can add evidence while keeping each place already cited. */
export function keepsSourcePlaces(original: Source[], corrected: Source[]): boolean {
  // the same place as a finding's own sources keep it: a cell reference without its $ signs, in any case
  const place = (source: Source) => `${source.docId}|${source.loc.replace(/\$/g, '').toLowerCase()}`;
  const places = new Set(corrected.map(place));
  return original.every((source) => places.has(place(source)));
}

/** Each paragraph keeps its placed citations at the same position, independent of marker numbers. */
export function keepsPlaces(original: Fitted, corrected: Fitted): boolean {
  const sourcesIn = (paragraph: string, sources: Source[]) =>
    markerPieces(paragraph, sources.length).flatMap(({ ref }) => ref === undefined ? [] : [sources[ref - 1]]);
  return corrected.paragraphs.length >= original.paragraphs.length
    && original.paragraphs.every((paragraph, index) => keepsSourcePlaces(
      sourcesIn(paragraph, original.sources), sourcesIn(corrected.paragraphs[index], corrected.sources),
    ));
}

/** A spacing-only edit can move the boundary without changing the quoted characters (#287). */
export function draftCitationStart(response: string, prefixLength: number | undefined): number {
  if (prefixLength === undefined) return 0;
  let left = prefixLength;
  for (const token of response.matchAll(/\S+/g)) {
    if (left < token[0].length) return token.index + left;
    left -= token[0].length;
  }
  return response.length;
}

/** A draft's cited text follows any verbatim responses. With no sources the draft only quotes earlier responses. */
export function withoutAbsentMarkers(text: string, draftSources?: readonly Source[]): string {
  if (draftSources?.length === 0) return text;
  const start = draftCitationStart(text, draftSources?.[0]?.draftCitationPrefixLength);
  return text.slice(0, start) + text.slice(start).replace(/\s*\[absent\]/g, '');
}

/** Finding history and search share their marker removal (#1482). */
export function findingTextWithoutNumericMarkers(paragraphs: readonly string[]): string {
  return withoutAbsentMarkers(paragraphs.join(' ')).replace(/\s*\[\d+\]/g, '');
}

/** A marker, with the source it names, or the text between markers. */
export interface MarkerPiece { text: string; ref?: number }

/**
 * The text cut at each marker, the same rule as `splitCited`: only a number naming one of the sources is a marker.
 * Absence markers have no source and are omitted from editable text (#636).
 * A draft can keep its annotations while renumbering the sources after a credit is removed.
 */
export function markerPieces(text: string, sourceCount: number, keepAbsence = false): MarkerPiece[] {
  const body = keepAbsence ? text : withoutAbsentMarkers(text);
  return body.split(/(\[\d+\])/).filter(Boolean).map((piece) => {
    const number = /^\[(\d+)\]$/.exec(piece);
    const ref = number ? Number(number[1]) : 0;
    return ref >= 1 && ref <= sourceCount ? { text: piece, ref } : { text: piece };
  });
}

/** Typed text to stored paragraphs: one per line, blank lines dropped. */
export const toParagraphs = (text: string): string[] => text.split(/\r?\n+/).map((x) => x.trim()).filter(Boolean);

/** `sourceCount` is how many sources the text can refer to. */
export function splitCited(text: string, sourceCount: number): CitedPart[] {
  const out: CitedPart[] = [];
  const push = (text: string, refs: number[] = [], absent = false) => {
    if (!text) return;
    const prev = out.at(-1);
    if (prev && !prev.refs.length && !prev.absent && !refs.length && !absent) prev.text += text;
    else out.push(absent ? { text, refs, absent: true } : { text, refs });
  };
  let run = '';
  let pending: { before: string; cited: string; refs: number[] } | null = null;
  const settle = () => {
    if (!pending) return;
    push(pending.before);
    push(pending.cited, pending.refs);
    pending = null;
  };
  for (const piece of text.split(/(\s*\[(?:\d+|absent)\])/)) {
    if (!piece) continue;
    const ref = Number(/^\s*\[(\d+)\]$/.exec(piece)?.[1]);
    if (ref >= 1 && ref <= sourceCount) {
      if (!pending) {
        const [before, cited] = lastSentence(run);
        pending = { before, cited, refs: [] };
        run = '';
      }
      if (!pending.refs.includes(ref)) pending.refs.push(ref);
    } else {
      settle();
      if (piece.trim() === '[absent]') {
        const [before, absent] = lastSentence(run);
        push(before);
        push(absent, [], true);
        run = '';
      } else {
        run += piece;
      }
    }
  }
  settle();
  push(run);
  return out;
}

/** Validate sentence endings in model text. Display parts may group sentences or split at mid-sentence markers. */
export function sentenceProblems(
  text: string, sources: Source[], showExcerpt: (excerpt: string) => string = (excerpt) => `“${excerpt}”`,
): string[] {
  const body = text.trim();
  const boundaries = /[.!?]["’”)\]]?((?:\s*\[(?:\d+|absent)\])*)(?:\s+|$)/g;
  const problems: string[] = [];
  let start = 0;
  let position = 0;
  for (const end of [...sentenceCuts(body, boundaries, true), body.length]) {
    const sentence = body.slice(start, end).trim();
    start = end;
    if (!sentence) continue;
    position += 1;
    const problem = sentenceProblem(sentence, sources);
    if (problem) {
      const firstWords = withoutMarkers(sentence, sources.length).trim().split(/\s+/, 6).join(' ');
      problems.push(`Sentence ${position} (${showExcerpt(firstWords)}) ${problem}`);
    }
  }
  return problems;
}

function sentenceProblem(sentence: string, sources: Source[]): string | undefined {
  const ending = /((?:\s*\[\d+\])+)[.!?]?["’”)]?$/.exec(sentence);
  const content = ending ? sentence.slice(0, ending.index) : sentence;
  if (content.endsWith('[absent]') && !ending && content !== '[absent]') return;
  if (!ending || !content.trim()) return 'needs an end citation or [absent].';
  const problems: string[] = [];
  const refs = new Set(Array.from(ending[1].matchAll(/\[(\d+)\]/g), (match) => Number(match[1])));
  for (const ref of refs) {
    const source = sources[ref - 1];
    if (!source?.doc.trim() || !source.loc.trim()) problems.push(`source ${ref} needs a document and a page or cell`);
    else if (!source.quote?.trim()) problems.push(`source ${ref} needs a quote`);
  }
  if (problems.length) return `has incomplete citations (${problems.join(', ')}).`;
}

/** A citation's note starts after its first place, outside an Excel-quoted tab name (#1889). */
export function firstCitationPlace(loc: string): string {
  const quotedTab = /^'(?:[^']|'')*'/.exec(loc);
  const note = loc.indexOf(' · ', quotedTab?.[0].length ?? 0);
  return note === -1 ? loc : loc.slice(0, note);
}

/** The page a citation's place names ("p. 12 · cl. 4" is page 12), or null when it names none ("Ops!F12"). */
export function pageOf(loc: string): number | null {
  const match = /p\.\s*(\d+)/.exec(firstCitationPlace(loc));
  return match ? +match[1] : null;
}

/** A whole answer or finding can cite its sources when its sentences have no individual annotations. */
export function restsOnAllSources(texts: string[], sourceCount: number, ownWords = false) {
  return sourceCount > 0 && !ownWords
    && !texts.some((text) =>
      text.includes('[absent]') || splitCited(text, sourceCount).some((part) => part.refs.length),
    );
}

/**
 * Whether a cited quote appears in a page's (or cell's) text exactly as written: no case, spacing or line-break
 * folding. A blank quote confirms nothing.
 */
export const findQuote = (pageText: string, quote: string): boolean => quote.trim() !== '' && pageText.includes(quote);

/**
 * The text of a page's items as PDF.js gives it: a line's last item ends with a line break, and marked-content
 * markers carry no text. Joined, it is the page's text that a quote is looked for in (`findQuote`).
 */
export function itemStrings(items: readonly object[]): string[] {
  const texts = items as { str?: unknown; hasEOL?: boolean }[];
  return texts.flatMap((item) => (typeof item.str === 'string' ? [item.str + (item.hasEOL ? '\n' : '')] : []));
}
