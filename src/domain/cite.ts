import type { CitationScope, Source } from './model';
import { cited, type Cited, type Piece } from './citedValue';

export { cited, plainCited, sameCited, type Cited, type Piece } from './citedValue';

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

/** The only marker grammar. A footnote definition is prose. */
export const CITATION_MARKER = String.raw`\[\^(?:\d+|absent)\](?!:)`;

export type CitedToken = string | { cite: number; spelling?: string } | { absent: true };

export function parseCited(text: string): CitedToken[] {
  const tokens: CitedToken[] = [];
  let start = 0;
  for (const match of text.matchAll(new RegExp(CITATION_MARKER, 'g'))) {
    if (start < match.index) tokens.push(text.slice(start, match.index));
    const label = match[0].slice(2, -1);
    const cite = Number(label);
    // Keep noncanonical digits (including numbers beyond JS precision) for a lossless round trip.
    tokens.push(label === 'absent' ? { absent: true } : label === String(cite) ? { cite } : { cite, spelling: label });
    start = match.index + match[0].length;
  }
  if (start < text.length) tokens.push(text.slice(start));
  return tokens;
}

function renderToken(token: CitedToken): string {
  if (typeof token === 'string') return token;
  return 'cite' in token ? `[^${token.spelling ?? token.cite}]` : '[^absent]';
}

function fitsSource(cite: number, count: number): boolean {
  return Number.isSafeInteger(cite) && cite >= 1 && cite <= count;
}

export function citedFromModel(text: string, sourceCount: number): Cited {
  const pieces: Piece[] = [];
  let prose = '';
  for (const token of parseCited(text)) {
    if (typeof token === 'string' || ('cite' in token && !fitsSource(token.cite, sourceCount))) {
      prose += renderToken(token);
      continue;
    }
    const words = prose.trimEnd();
    const before = prose.slice(words.length);
    if (words) pieces.push(words);
    pieces.push(before ? { ...token, before } : token);
    prose = '';
  }
  if (prose) pieces.push(prose);
  return cited(pieces);
}

export function renderPieces(value: Cited): string {
  return typeof value === 'string' ? value : value.map((piece) =>
    typeof piece === 'string' ? piece : (piece.before ?? '') + renderToken(piece)).join('');
}

export const renderCited = (tokens: readonly CitedToken[]): string => tokens.map(renderToken).join('');

export function stripMarkers(text: string, scope?: { draftPrefix?: number; keepNumeric?: boolean }): string {
  const start = draftCitationStart(text, scope?.draftPrefix);
  const tokens = parseCited(text.slice(start)).map((token) =>
    scope?.keepNumeric && typeof token === 'object' && 'cite' in token ? renderToken(token) : token);
  return text.slice(0, start) + tokens.map((token, index) =>
    typeof token !== 'string' ? '' : typeof tokens[index + 1] === 'object' ? token.trimEnd() : token,
  ).join('');
}

const WORD = /\S+/g;

/**
 * A file text that differs from `stored` only in spacing (and has no markers, like a Q&A cell) gets the stored
 * citation markers back, each after the same word it followed, so respacing loses no citation position (#1215, #288).
 * A text whose words differ is returned as given.
 */
export function carryMarkers(stored: string, file: string, draftPrefix?: number): string {
  const wordsOf = (text: string) => [...text.matchAll(WORD)];
  const plain = stripMarkers(stored, { draftPrefix });
  const fileWords = wordsOf(file);
  if (wordsOf(plain).map((word) => word[0]).join(' ') !== fileWords.map((word) => word[0]).join(' ')) return file;
  const start = draftCitationStart(stored, draftPrefix);
  const tokens = parseCited(stored.slice(start));
  const afterWord = new Map<number, string[]>();
  let seen = stored.slice(0, start);
  tokens.forEach((token, index) => {
    if (typeof token === 'string') {
      seen += typeof tokens[index + 1] === 'object' ? token.trimEnd() : token;
      return;
    }
    const at = wordsOf(seen).length;
    afterWord.set(at, [...(afterWord.get(at) ?? []), renderToken(token)]);
  });
  let out = (afterWord.get(0) ?? []).join('');
  let end = 0;
  fileWords.forEach((word, index) => {
    const wordEnd = word.index + word[0].length;
    out += file.slice(end, wordEnd) + (afterWord.get(index + 1) ?? []).map((marker) => ` ${marker}`).join('');
    end = wordEnd;
  });
  return out + file.slice(end);
}

function invalidTokens(text: string, sourceCount: number) {
  return parseCited(text).filter((token): token is { cite: number; spelling?: string } =>
    typeof token === 'object' && 'cite' in token && !fitsSource(token.cite, sourceCount),
  );
}

export function invalidMarkers(text: string, sourceCount: number): number[] {
  return invalidTokens(text, sourceCount).map((token) => token.cite);
}

export function markerProblem(ref: number | string): string {
  const marker = typeof ref === 'number' ? renderToken({ cite: ref }) : ref;
  return `Marker ${marker} names no source.`;
}

export const appWritten = (origin: string | undefined): boolean => origin === 'ai' || origin === 'chat';

export function newInvalidMarker(before: string, after: string, sourceCount: number): string | undefined {
  const existing = new Map<string, number>();
  for (const token of invalidTokens(before, sourceCount)) {
    const marker = renderToken(token);
    existing.set(marker, (existing.get(marker) ?? 0) + 1);
  }
  for (const token of invalidTokens(after, sourceCount)) {
    const marker = renderToken(token);
    const count = existing.get(marker);
    if (!count) return marker;
    existing.set(marker, count - 1);
  }
}

/** True when `after` holds a citation marker that `before` does not: a person typed one (#288). */
export function addsMarker(before: string, after: string): boolean {
  const markers = (text: string) => parseCited(text).filter((token) => typeof token === 'object').map(renderToken);
  const existing = markers(before);
  return markers(after).some((marker) => {
    const at = existing.indexOf(marker);
    if (at < 0) return true;
    existing.splice(at, 1);
    return false;
  });
}

export type CitationProvenance = { origin?: string; sources?: readonly Source[]; quotesEarlierResponses?: boolean };

/** The subject's citation context, without copying its sources into an audit entry. */
export function citationScope(provenance?: CitationProvenance): CitationScope {
  const sources = provenance?.sources ?? [];
  const quoted = sources[0]?.draftCitationPrefixLength;
  return {
    ...(provenance?.origin ? { origin: provenance.origin } : {}),
    sourceCount: sources.length,
    ...(quoted !== undefined ? { draftPrefix: quoted } : {}),
    ...(provenance?.quotesEarlierResponses ? { quotesEarlierResponses: true } : {}),
  };
}

export function textForCitationScope(text: string, scope: CitationScope): string {
  // A source-free draft only quotes earlier responses (#287); none of that text is ours to interpret.
  if (!appWritten(scope.origin) || (scope.quotesEarlierResponses && !scope.sourceCount)) return text;
  return stripMarkers(text, { draftPrefix: scope.draftPrefix, keepNumeric: !scope.sourceCount });
}

export function responseTextFor(response: string, provenance?: CitationProvenance): string {
  return textForCitationScope(response, citationScope(provenance));
}

type FindingCitation = { origin: string | undefined; sources: readonly Source[]; aiDetail?: boolean };

export function findingCitationScope(finding: FindingCitation): CitationScope {
  // A repository projection can omit fields at runtime. Only response sources can carry a draft prefix.
  // a reassessed finding carries the model's citations, whoever raised it
  return { origin: finding.aiDetail ? 'ai' : finding.origin, sourceCount: finding.sources?.length ?? 0 };
}

/** Plain detail from a finding or a projection of one. */
export function findingText(finding: FindingCitation, text: string): string {
  return textForCitationScope(text, findingCitationScope(finding));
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
  if (!prefixLength) return 0;
  let left = prefixLength;
  for (const token of response.matchAll(/\S+/g)) {
    if (left < token[0].length) return token.index + left;
    left -= token[0].length;
  }
  return response.length;
}

/** A marker with its valid source number, or literal text. */
interface MarkerPiece { text: string; ref?: number }

export function markerPieces(text: string, sourceCount: number, keepAbsence = false): MarkerPiece[] {
  const tokens = parseCited(text);
  return tokens.flatMap((token, index) => {
    if (typeof token === 'string') {
      const next = tokens[index + 1];
      return [{ text: !keepAbsence && typeof next === 'object' && 'absent' in next ? token.trimEnd() : token }];
    }
    if ('absent' in token) return keepAbsence ? [{ text: renderToken(token) }] : [];
    const ref = token.cite;
    return [{ text: renderToken(token), ...(fitsSource(ref, sourceCount) ? { ref } : {}) }];
  });
}

export function splitCited(text: string, sourceCount: number): CitedPart[] {
  return splitPieces(citedFromModel(text, sourceCount));
}

export function splitPieces(value: Cited): CitedPart[] {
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
  const pieces = typeof value === 'string' ? [value] : value;
  for (const token of pieces) {
    if (token === '') continue;
    if (typeof token !== 'string' && 'cite' in token) {
      if (!pending) {
        const [before, cited] = lastSentence(run);
        pending = { before, cited, refs: [] };
        run = '';
      }
      if (!pending.refs.includes(token.cite)) pending.refs.push(token.cite);
      continue;
    }
    settle();
    if (typeof token !== 'string' && 'absent' in token) {
      const [before, absent] = lastSentence(run);
      push(before);
      push(absent, [], true);
      run = '';
    } else {
      run += token;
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
      const firstWords = stripMarkers(sentence).trim().split(/\s+/, 6).join(' ');
      problems.push(`Sentence ${position} (${showExcerpt(firstWords)}) ${problem}`);
    }
  }
  return problems;
}

function sentenceProblem(sentence: string, sources: Source[]): string | undefined {
  const tokens = parseCited(sentence.replace(/[.!?]?["’”)]?$/, '').trimEnd());
  const refs = new Set<number>();
  let absent = false;
  while (tokens.length) {
    const token = tokens.at(-1)!;
    if (typeof token === 'string' && token.trim()) break;
    tokens.pop();
    if (typeof token === 'string') continue;
    if ('cite' in token) refs.add(token.cite);
    else absent = true;
  }
  const hasContent = tokens.some((token) => typeof token === 'string' && token.trim());
  if (absent && !refs.size && hasContent) return;
  if (!refs.size || !hasContent) return 'needs an end citation or [^absent].';
  const problems: string[] = [];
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

/** Renumber only citation tokens. Corrections reject invalid references even when another marker is valid. */
export function renumberMarkers(
  text: string, renumber: ReadonlyMap<number, number>, count: number, once: boolean, keepInvalid: boolean,
): string {
  let out = '';
  let previous: number | undefined;
  for (const token of parseCited(text)) {
    if (typeof token === 'string' || 'absent' in token) {
      out += renderCited([token]);
      if (typeof token !== 'string' || token.trim()) previous = undefined;
      continue;
    }
    const ref = renumber.get(token.cite);
    if (keepInvalid && !fitsSource(token.cite, count)) {
      out += renderCited([token]);
      previous = undefined;
    } else {
      out = out.trimEnd();
      if (ref !== undefined && (!once || previous !== ref)) out += ` ${renderCited([{ cite: ref }])}`;
      previous = ref;
    }
  }
  return out;
}
