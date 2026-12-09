import type { Question, Source } from './model';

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
interface CitedPart { text: string; refs: number[]; absent?: true }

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
export const plainText = (text: string, sourceCount: number): string =>
  splitCited(text, sourceCount).map((part) => part.text).join('');

export const withoutMarkers = plainText;

/** The marker spellings shared by cited text and draft sentence boundaries. */
const NUMERIC_MARKER = /\[\d+\]/.source;
const ABSENCE = '[absent]';
const ABSENT_MARKER = ABSENCE.replace(/[\[\]]/g, '\\$&');
export const CITATION_MARKER = `(?:${NUMERIC_MARKER}|${ABSENT_MARKER})`;
const MARKERS = new RegExp(CITATION_MARKER, 'g');

type CitationPiece = { text: string; marker?: string; number?: number; ref?: number; absent?: true };

/** Preserve the spelling, repetitions, and preceding whitespace of every token. */
export function parseCited(text: string, sourceCount: number): { parts: CitationPiece[]; invalid: number[] } {
  const parts: CitationPiece[] = [];
  const invalid: number[] = [];
  let start = 0;
  for (const match of text.matchAll(MARKERS)) {
    let boundary = match.index;
    while (boundary > start && /\s/.test(text[boundary - 1])) boundary--;
    if (start < boundary) parts.push({ text: text.slice(start, boundary) });
    const marker = match[0];
    const space = text.slice(boundary, match.index);
    if (marker === ABSENCE) {
      parts.push({ text: space, marker, absent: true });
    } else {
      const number = Number(marker.slice(1, -1));
      const ref = number >= 1 && number <= sourceCount ? number : undefined;
      if (ref === undefined) invalid.push(number);
      parts.push({ text: space, marker, number, ref });
    }
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ text: text.slice(start) });
  return { parts, invalid };
}

export function renderCited(parts: readonly CitationPiece[]): string {
  return parts.map(({ text, marker }) => text + (marker ?? '')).join('');
}

/** String boundary for callers that keep citations and prose exactly as stored. */
export function citedString(text: string, sourceCount: number): string {
  return renderCited(parseCited(text, sourceCount).parts);
}

export const citedParagraphs = (body: readonly string[], sourceCount: number): string[] =>
  body.map((text) => citedString(text, sourceCount));

export const responseWithCitations = (question: Pick<Question, 'response' | 'provenance'>): string =>
  citedString(question.response, question.provenance?.sources?.length ?? 0);

export const numericCitation = (number: number): string => `[${number}]`;

/** Legacy prompt and history projections ignore the source count. */
export function withoutCitedTokens(text: string, replacement = ''): string {
  return renderCited(parseCited(text, 0).parts.map((part) => part.marker ? { text: replacement } : part));
}

/** Replace numeric marks with labels without changing their preceding whitespace. */
export function labelCitations(text: string, label: (number: number) => string): string {
  return renderCited(parseCited(text, 0).parts.map((part) =>
    part.number === undefined ? part : { text: part.text + label(part.number) }));
}

/** Fit drops unplaced marks and can collapse adjacent references to the same place. */
export function fitCitedText(text: string, renumber: ReadonlyMap<number, number>, once: boolean): string {
  const parts = parseCited(text, 0).parts.map((part) => {
    if (part.number === undefined) return part;
    const ref = renumber.get(part.number);
    return ref === undefined ? { text: '' } : { text: ' ', marker: numericCitation(ref) };
  });
  const fitted = renderCited(parts).replace(/\{([^{}|]+)\|[^{}]*\}/g, '$1');
  const duplicates = new RegExp(String.raw` (${NUMERIC_MARKER})(?: ?\1)+`, 'g');
  return once ? fitted.replace(duplicates, ' $1') : fitted;
}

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
  const parts = parseCited(text.slice(start), 0).parts.filter((part) => !part.absent);
  return text.slice(0, start) + renderCited(parts);
}

/** Finding history and search share their marker removal (#1482). */
export function findingTextWithoutNumericMarkers(paragraphs: readonly string[]): string {
  const text = withoutAbsentMarkers(paragraphs.join(' '));
  return renderCited(parseCited(text, 0).parts.filter((part) => part.number === undefined));
}

/** A marker, with the source it names, or the text between markers. */
interface MarkerPiece { text: string; ref?: number }

/**
 * The text cut at each marker, the same rule as `splitCited`: only a number naming one of the sources is a marker.
 * Absence markers have no source and are omitted from editable text (#636).
 * A draft can keep its annotations while renumbering the sources after a credit is removed.
 */
export function markerPieces(text: string, sourceCount: number, keepAbsence = false): MarkerPiece[] {
  const body = keepAbsence ? text : withoutAbsentMarkers(text);
  const pieces: MarkerPiece[] = [];
  let run = '';
  for (const part of parseCited(body, sourceCount).parts) {
    run += part.text;
    if (part.number === undefined) {
      run += part.marker ?? '';
      continue;
    }
    if (run) pieces.push({ text: run });
    run = '';
    // Keep out-of-range tokens separate for callers that inspect the next piece.
    pieces.push(part.ref === undefined ? { text: part.marker! } : { text: part.marker!, ref: part.ref });
  }
  if (run) pieces.push({ text: run });
  return pieces;
}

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
  for (const part of parseCited(text, sourceCount).parts) {
    const { ref } = part;
    if (ref !== undefined) {
      if (!pending) {
        const [before, cited] = lastSentence(run);
        pending = { before, cited, refs: [] };
        run = '';
      }
      if (!pending.refs.includes(ref)) pending.refs.push(ref);
    } else {
      settle();
      if (part.absent) {
        const [before, absent] = lastSentence(run);
        push(before);
        push(absent, [], true);
        run = '';
      } else {
        run += part.text + (part.marker ?? '');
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
  const boundaries = new RegExp(String.raw`[.!?]["’”)\]]?((?:\s*${CITATION_MARKER})*)(?:\s+|$)`, 'g');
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
  const ending = new RegExp(String.raw`((?:\s*${NUMERIC_MARKER})+)[.!?]?["’”)]?$`).exec(sentence);
  const content = ending ? sentence.slice(0, ending.index) : sentence;
  if (content.endsWith(ABSENCE) && !ending && content !== ABSENCE) return;
  if (!ending || !content.trim()) return 'needs an end citation or [absent].';
  const problems: string[] = [];
  const refs = new Set(parseCited(ending[1], sources.length).parts.flatMap((part) =>
    part.number === undefined ? [] : [part.number]));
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
