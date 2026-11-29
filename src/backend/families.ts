/**
 * Document families: drafts of one agreement, ordered by when they were prepared.
 *
 * Same-name files in two or more dated sibling folders form a family, ordered by folder date.
 * Undated siblings and distinct reporting periods stay independent.
 * Versions in one folder form a family when an explicit mark (v3, version 3, draft 3, rev 3, Rev A)
 * establishes the order. Byte-identical copies are already one document.
 *
 * Dates are read month first, as en-US writes them (03-04-2026 is March 4); a date that is valid only day first
 * (13-04-2026) is read that way. Nothing here asks a model.
 */
import { control } from '../control';
import { dateIn, dateInReportTitle, MONTH_NAME, monthOf, periodDate } from './documentDates';
import { nameAlternatives, namedRelation } from './documentRelations';
import type { DocRecord } from './documents';
import { fold, tokens } from './words';

export { folderDate } from './documentDates';

/** where a file a person attached in the app is kept (documents.ts): in no deal folder, under its document's id */
export const ATTACHED = '@attachments';
/** a document's path as the data room shows it: the data room's own folder name, then its path inside; an attached file by the name it was attached under */
export const roomPath = (r: { folder: string; rel: string; name?: string }) => {
  const rel = r.folder === ATTACHED && r.name ? r.rel.replace(/[^\\/]*$/, () => r.name!.replace(/[\\/]/g, '_')) : r.rel;
  return `${r.folder.split(/[\\/]/).filter(Boolean).pop() ?? ''}/${rel}`.replace(/^\//, '');
};
/** a folder of another project's documents: "Precedents", "12. Precedent documents", never "Conditions Precedent" (core documents, part 1) */
export const PRECEDENTS = /^[\d\s._)-]*precedents?(?:\s+documents?)?$/i;
/** whether a path, from the data room's own folder, runs through a precedents folder (the data room's own folder counts) */
export const inPrecedents = (path: string) => path.split(/[\\/]/).slice(0, -1).some((p) => PRECEDENTS.test(p.trim()));
/** what families need of a document: its id, its path inside the data room (folders and name), and when the app first saw it */
export interface Draft { docId: string; path: string; seen?: string }
/** one family: its drafts, newest first, each with the date read from its folder, if any */
export interface Family { name: string; drafts: { docId: string; date: string | null }[] }

const CADENCE = /\b(daily|weekly|monthly|quarterly|annual|yearly)\b/;
const titleWords = (text: string) => tokens(text).map(fold).join(' ');
const kinds = new Map<string, 'record' | 'instrument'>();
for (const kind of control.lists.seriesWords) kinds.set(titleWords(kind), 'record');
for (const kind of [...control.lists.instrumentWords, ...control.lists.relationWords]) {
  kinds.set(titleWords(kind), 'instrument');
}
const termPattern = (terms: string[]) => new RegExp(
  `(?<!\\S)(?:${terms.sort((a, b) => b.length - a.length).join('|') || '(?!)'})(?!\\S)`, 'g',
);
const subjectWords = [
  'about', 'against', 'by', 'for', 'from', 'in', 'of', 'on', 're', 'regarding', 'to', 'under', 'with',
];
const titleBreak = /\s[-–—]\s|[():[\]]/;
const titleParts = /(\s[-–—]\s|[()[\]])/;
const titlePattern = termPattern([...kinds.keys(), ...subjectWords]);
const subjectBreak = new RegExp(`(?<![\\p{L}\\p{N}])(?:${subjectWords.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
const filingNote = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:issued|filed|published|printed|released|(?:issue|filing|publication|release) date`
    + String.raw`|date of (?:issue|filing|publication|release))`
    + String.raw`(?![\p{L}\p{N}])`, 'iu',
);

function titlePhrase(words: string) {
  let kind: 'record' | 'instrument' | undefined;
  let kindEnd = -1;
  for (const match of words.matchAll(titlePattern)) {
    const next = kinds.get(match[0]);
    const end = match.index + match[0].length;
    const reference = kind === 'record' && /^(?:permit|licen[cs]e)$/.test(match[0]) && match.index === kindEnd + 1
      && /^ (?:no \d+|number \d+|\d{5,})(?: |$)/.test(words.slice(end));
    if (kind && (!next || reference)) return { kind, cadence: CADENCE.exec(words.slice(0, match.index))?.[1] };
    if (next) {
      kind = next;
      kindEnd = end;
    }
  }
  return { kind, cadence: CADENCE.exec(words)?.[1] };
}

/** A cadence can lead a separate report qualifier. */
function cadenceQualifier(phrase: string): string | undefined {
  const words = titleWords(phrase).replace(/^prepared /, '');
  const cadence = CADENCE.exec(words);
  return cadence?.index === 0 && titlePhrase(words).kind !== 'instrument' ? cadence[1] : undefined;
}

/** A report's subject or a title suffix can name an instrument without changing the document kind (#432). */
function documentTitle(name: string) {
  let cadence: string | undefined;
  const phrases = name.split(titleBreak);
  for (const [index, phrase] of phrases.entries()) {
    const title = titlePhrase(titleWords(phrase));
    cadence ??= title.cadence;
    if (!title.kind) continue;
    if (title.kind === 'record' && !cadence) {
      cadence = phrases.slice(index + 1).map(cadenceQualifier).find(Boolean);
    }
    return { kind: title.kind, cadence };
  }
  return { cadence };
}

const aliases = control.lists.synonyms
  .filter((group) => group.some((name) => documentTitle(name).kind === 'instrument')).flat().map(titleWords);
const instrumentAliases = termPattern(aliases);
const instruments = new Set([...aliases, ...[...kinds.keys()].filter((word) => kinds.get(word) === 'instrument')]);
const subjectPattern = termPattern([...instruments, ...subjectWords]);

const startsWithInstrument = (words: string) => {
  const first = words.match(subjectPattern)?.[0];
  return first !== undefined && instruments.has(first);
};

function namesInstrument(name: string): boolean {
  const words = titleWords(name.split(/\bdated\b/i)[0]);
  const last = [...words.matchAll(subjectPattern)].at(-1);
  return last !== undefined && last.index + last[0].length === words.length && instruments.has(last[0]);
}

interface NameSpan { start: number; end: number }

/** Read the period from the report's own phrases, leaving the instrument subject out (#432). */
function reportPhrase(phrase: string, filingDate?: NameSpan): string {
  const note = filingNote.exec(phrase);
  const end = Math.min(note?.index ?? phrase.length, filingDate?.start ?? phrase.length);
  phrase = phrase.slice(0, end);
  const words = titleWords(phrase);
  if (startsWithInstrument(words) && titlePhrase(words).kind !== 'record') return '';
  for (const boundary of phrase.matchAll(subjectBreak)) {
    const subject = phrase.slice(boundary.index + boundary[0].length);
    if (startsWithInstrument(titleWords(subject))) return phrase.slice(0, boundary.index);
  }
  return phrase;
}

const attachmentTitle = new RegExp(
  '(?:^|[(:]|\\[)\\s*' + namedRelation(nameAlternatives(control.lists.relationWords)), 'i',
);

/** Use an explicit relation to a named instrument as evidence of an attachment (#432). */
function namesAgreementPart(stem: string): boolean {
  return stem.split(/\s[-–—]\s/).some((phrase) => {
    const name = phrase.replace(/(?<=\S)[_-]+(?=\S)/g, ' ');
    const part = attachmentTitle.exec(name);
    return !!part && namesInstrument(part[1]);
  });
}

function reportCadence(stem: string, dirs: string[]): string | undefined {
  if (namesAgreementPart(stem)) return undefined;
  const title = documentTitle(stem);
  if (title.kind === 'instrument') return undefined;
  if (title.kind === 'record' && title.cadence) return title.cadence;
  const context = dirs.reverse().map((folder) => documentTitle(folder.replace(/\breporting\s*$/i, 'reports')))
    .find((folder) => folder.kind === 'record' && folder.cadence);
  if (title.kind === 'record') return context?.cadence;
  return context && !titleWords(stem).match(instrumentAliases) ? title.cadence ?? context.cadence : undefined;
}

/** First calendar date of the reporting period, used for grouping and series order. */
function reportingPeriod(date: string, cadence: string): string {
  const [year, month] = date.split('-');
  if (cadence === 'annual' || cadence === 'yearly') return `${year}-01-01`;
  if (cadence === 'quarterly') {
    const firstMonth = Math.floor((Number(month) - 1) / 3) * 3 + 1;
    return `${year}-${String(firstMonth).padStart(2, '0')}-01`;
  }
  if (cadence === 'monthly') return `${year}-${month}-01`;
  return date;
}

const runningPeriod = /^(?:no\.?|number|#|week|day|month|issue|period)\s*(\d{1,4})$/i;

function periodExpression(text: string, cadence: string): { key: string; date?: string } | undefined {
  const named = periodDate(text, { cadence });
  if (named) {
    const date = reportingPeriod(named, cadence);
    return { key: date, date };
  }
  const number = runningPeriod.exec(text);
  return number ? { key: `number:${number[1].padStart(4, '0')}` } : undefined;
}

const periodCue = new RegExp('(?:^| )(?:for|as (?:of|at)|through|reporting period|(?:for )?(?:the )?'
  + '(?:(?:\\d+|three|six|nine|twelve) )?(?:period|month|quarter|year|week|day) (?:of|ended|ending))$');

function hasPeriodPrefix(text: string): boolean {
  const prefix = titleWords(text);
  const words = prefix.replace(periodCue, '');
  if (prefix && !words) return true;
  const end = [...words.matchAll(titlePattern)].at(-1);
  return end !== undefined && end.index + end[0].length === words.length && kinds.get(end[0]) === 'record';
}

const assetWords = termPattern(['wind farm', ...control.lists.partWords.map(titleWords)]);
const namesAsset = (text: string) => !!titleWords(text).match(assetWords);

/** Match a complete expression before any literal qualifier, preserving that qualifier in the name. */
function periodAtStart(text: string, cadence: string, afterRecord = false) {
  const whole = periodExpression(text, cadence);
  if (whole) return { ...whole, end: text.length };
  for (const boundary of [...text.matchAll(/[\s_-]+/g)].reverse()) {
    const after = text.slice(boundary.index + boundary[0].length);
    if (!afterRecord && !namesAsset(after)) continue;
    if (dateInReportTitle(after) || periodDate(after, { cadence })) continue;
    const period = periodExpression(text.slice(0, boundary.index), cadence);
    if (period?.date) return { ...period, end: boundary.index };
  }
  return undefined;
}

function periodAfterTitle(left: string, right: string, cadence: string, start: number) {
  const followsRecord = hasPeriodPrefix(left);
  if (!followsRecord && !namesAsset(left)) return undefined;
  const period = periodAtStart(right, cadence, followsRecord);
  return period && { ...period, start, end: start + period.end };
}

function periodBeforeTitle(left: string, right: string, cadence: string, start: number, end: number) {
  if (documentTitle(right).kind !== 'record') return undefined;
  const period = periodExpression(left, cadence);
  return period && { ...period, start, end };
}

/** A named period stands on its own or adjoins the record's name. */
function periodInPhrase(phrase: string, cadence: string) {
  const title = phrase.trimEnd();
  const start = title.search(/\S/);
  if (start < 0) return undefined;
  const prefix = periodAtStart(title.slice(start), cadence);
  if (prefix) return { ...prefix, start, end: start + prefix.end };
  let relative: ReturnType<typeof periodBeforeTitle>;
  for (const boundary of title.matchAll(/[\s_:-]+/g)) {
    const left = title.slice(start, boundary.index);
    const rightAt = boundary.index + boundary[0].length;
    const right = title.slice(rightAt);
    const trailing = periodAfterTitle(left, right, cadence, rightAt);
    if (trailing?.date) return trailing;
    const leading = periodBeforeTitle(left, right, cadence, start, boundary.index);
    if (leading?.date) return leading;
    relative ??= trailing ?? leading;
  }
  return relative;
}

function calendarDateAtEnd(phrase: string) {
  const date = dateInReportTitle(phrase);
  return date?.end === phrase.trimEnd().length ? date : undefined;
}

function calendarPhrase(phrase: string) {
  const date = calendarDateAtEnd(phrase);
  return date && !phrase.slice(0, date.start).trim() ? date : undefined;
}

/** An explicit report-period label takes precedence over a following filing note. */
function trailingFilingDate(phrase: string) {
  const date = calendarDateAtEnd(phrase);
  return date && !periodCue.test(titleWords(phrase.slice(0, date.start))) ? date : undefined;
}

const isDash = (separator = '') => /^[-–—]$/.test(separator.trim());
const opensTitleNote = (separator: string) => separator === '(' || separator === '[';

function adjacentFilingDate(phrases: string[], index: number, direction: -1 | 1) {
  const separator = phrases[index + direction];
  const adjacent = phrases[index + 2 * direction] ?? '';
  if (isDash(separator)) return calendarPhrase(adjacent);
  if (!opensTitleNote(separator)) return undefined;
  if (direction === 1) return calendarPhrase(adjacent);
  const previous = trailingFilingDate(adjacent);
  return previous?.precision === 'day' ? previous : undefined;
}

/** Assign filing dates to their labels before reading reporting periods. */
function filingDates(phrases: string[]): Map<number, NameSpan> {
  const dates = new Map<number, NameSpan>();
  for (let index = 0; index < phrases.length; index += 2) {
    const phrase = phrases[index];
    const label = filingNote.exec(phrase);
    if (!label) continue;
    const from = label.index + label[0].length;
    const inline = dateInReportTitle(phrase.slice(from));
    const next = adjacentFilingDate(phrases, index, 1);
    const before = phrase.slice(0, label.index).trimEnd();
    const previous = trailingFilingDate(before);
    const previousPhrase = before ? undefined : adjacentFilingDate(phrases, index, -1);
    if (inline) dates.set(index, { start: from + inline.start, end: from + inline.end });
    else if (next) dates.set(index + 2, next);
    else if (previous) dates.set(index, previous);
    else if (previousPhrase) dates.set(index - 2, previousPhrase);
  }
  return dates;
}

function maskedTitle(phrases: string[], notes: Map<number, NameSpan>, periods?: Map<number, NameSpan>): string {
  return phrases.map((phrase, index) => {
    const spans = [notes.get(index), periods?.get(index)]
      .filter((span): span is NameSpan => span !== undefined).sort((a, b) => b.start - a.start);
    for (const { start, end } of spans) phrase = `${phrase.slice(0, start)}#${phrase.slice(end)}`;
    return phrase;
  }).join('').toLowerCase();
}

/** A date attached to the named agreement usually describes that agreement. */
function instrumentDate(phrase: string, previous: string, separator: string, cadence: string): boolean {
  if (filingNote.test(previous) || reportPhrase(previous) === previous) return false;
  const day = calendarPhrase(phrase)?.precision === 'day';
  if (opensTitleNote(separator)) return day || !periodDate(phrase.trim(), { cadence });
  return isDash(separator) && day && !dateInReportTitle(previous);
}

/** Read a period after a filing date only when a reporting label introduces it. */
function periodAfterFilingDate(phrase: string, cadence: string, filingDate?: NameSpan) {
  if (!filingDate) return undefined;
  const suffix = phrase.slice(filingDate.end);
  const period = periodInPhrase(reportPhrase(suffix), cadence);
  if (!period || !periodCue.test(titleWords(suffix.slice(0, period.start)))) return undefined;
  return { ...period, start: filingDate.end + period.start, end: filingDate.end + period.end };
}

/** Use the same matched title expression for draft identity and for the core-series name. */
function periodInTitle(stem: string, cadence: string) {
  const phrases = stem.split(titleParts);
  const notes = filingDates(phrases);
  const name = maskedTitle(phrases, notes);
  const periods = new Map<number, NameSpan>();
  let found: ReturnType<typeof periodInPhrase>;
  for (let index = 0; index < phrases.length; index += 2) {
    const phrase = phrases[index];
    const separator = phrases[index - 1];
    const previous = (phrases[index - 2] ?? '').trim();
    if (instrumentDate(phrase, previous, separator, cadence)) continue;
    const filingDate = notes.get(index);
    const period = periodInPhrase(reportPhrase(phrase, filingDate), cadence)
      ?? periodAfterFilingDate(phrase, cadence, filingDate);
    if (!period) continue;
    if (found && found.key !== period.key) return { name, period: undefined };
    found = period;
    periods.set(index, period);
  }
  return { name: found ? maskedTitle(phrases, notes, periods) : name, period: found };
}

/** Folders named for a revision stage do not identify an asset or agreement. */
const STAGE = new RegExp(
  String.raw`^(?:\d+\.?\s*)?(?:executed|execution|signed|final|conformed|clean|drafts?|versions?)`
    + String.raw`(?:\s+(?:copies|copy|versions?|documents?|drafts?))?$`, 'i',
);
export const isStageFolder = (name: string) => STAGE.test(name.trim());

const DATE_SEPARATOR = '[\\s._–—-]';
const MONTH_LABEL = `(${MONTH_NAME}|\\(${MONTH_NAME}\\))`;
const monthAfterDate = new RegExp(`^${DATE_SEPARATOR}*${MONTH_LABEL}(?=$|${DATE_SEPARATOR})${DATE_SEPARATOR}*`, 'i');
const monthBeforeDate = new RegExp(`(?:^|${DATE_SEPARATOR})${MONTH_LABEL}${DATE_SEPARATOR}*$`, 'i');
const monthInLabel = (label: string) => monthOf(label.replace(/[()]/g, ''));

/** Keep the folder's label after removing the filing date and any adjacent repetition of its month. */
function reportFolderLabel(folder: string, dated: NonNullable<ReturnType<typeof dateIn>>, cadence: string): string {
  let before = folder.slice(0, dated.start);
  let after = folder.slice(dated.end);
  if (cadence === 'monthly') {
    const month = Number(dated.date.split('-')[1]);
    const leading = monthAfterDate.exec(after);
    const trailing = monthBeforeDate.exec(before);
    if (leading && monthInLabel(leading[1]) === month) after = after.slice(leading[0].length);
    if (trailing && monthInLabel(trailing[1]) === month) before = before.slice(0, trailing.index);
  }
  const label = `${before.trim()} ${after.trim()}`.replace(/^[\s._–—-]+|[\s._–—-]+$/g, '');
  const filingStage = isStageFolder(label) || label.match(filingNote)?.[0] === label;
  return filingStage ? '' : label.toLowerCase();
}

/** The period and asset label of a report in a dated folder, shared by draft grouping and core series (#432). */
export function datedReport(parts: string[], dated = dateIn(parts.at(-2) ?? '')) {
  if (!dated) return undefined;
  const file = parts[parts.length - 1];
  const stem = file.replace(/\.[a-z0-9]{1,5}$/i, '');
  const cadence = reportCadence(stem, parts.slice(0, -1));
  if (!cadence) return undefined;
  const title = periodInTitle(stem, cadence);
  const folder = parts[parts.length - 2];
  const filingPeriod = cadence === 'monthly' ? reportingPeriod(dated.date, cadence) : dated.date;
  return {
    seriesName: title.name,
    draftName: `${title.name}${file.slice(stem.length)}`,
    period: title.period?.key ?? filingPeriod,
    label: reportFolderLabel(folder, dated, cadence),
  };
}

/** Compare paths and identifiers the same way on every PC. */
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Families evidenced by dated sibling folders or explicit version marks. */
export function families(docs: Draft[]): Family[] {
  const groups = new Map<string, (Draft & { date: string; folder: string })[]>();
  // Another project's document is never a draft of this deal's.
  docs = docs.filter((d) => !inPrecedents(d.path));
  for (const doc of docs) {
    const parts = doc.path.split(/[\\/]/).filter(Boolean);
    const folder = parts.at(-2) ?? '';
    const dated = dateIn(folder);
    if (!dated) continue;
    const report = datedReport(parts, dated);
    const name = `${parts.slice(0, -2).join('/')}\u0000${report?.draftName ?? parts.at(-1)}`;
    const key = (report ? `${name}\u0000${report.label}\u0000${report.period}` : name).toLowerCase();
    const siblings = groups.get(key) ?? [];
    siblings.push({ ...doc, date: dated.date, folder: folder.toLowerCase() });
    groups.set(key, siblings);
  }
  const out: Family[] = [];
  for (const drafts of groups.values()) {
    if (drafts.length < 2 || new Set(drafts.map((draft) => draft.folder)).size !== drafts.length) continue;
    drafts.sort((a, b) => compareText(b.date, a.date) || compareText(b.path, a.path) || compareText(a.docId, b.docId));
    const name = drafts[0].path.split(/[\\/]/).pop()!;
    out.push({ name, drafts: drafts.map(({ docId, date }) => ({ docId, date })) });
  }
  // versions in one folder: only an explicit mark counts, never a download copy "(1)" or a dated series
  const inFamily = new Set(out.flatMap((f) => f.drafts.map((d) => d.docId)));
  const marked = new Map<string, { d: Draft; mark: number[] }[]>();
  for (const d of docs) {
    if (inFamily.has(d.docId)) continue;
    const parts = d.path.split(/[\\/]/).filter(Boolean); const v = versionOf(parts[parts.length - 1]); if (!v) continue;
    const key = `${parts.slice(0, -1).join('/')}\u0000${v.base}`.toLowerCase();
    const g = marked.get(key) ?? []; g.push({ d, mark: v.mark }); marked.set(key, g);
  }
  for (const g of marked.values()) {
    if (g.length < 2) continue;
    g.sort((a, b) => compareMarks(b.mark, a.mark) || ((a.d.seen ?? '') !== (b.d.seen ?? '') ? ((a.d.seen ?? '') < (b.d.seen ?? '') ? 1 : -1) : a.d.path < b.d.path ? 1 : -1));
    out.push({ name: g[0].d.path.split(/[\\/]/).pop()!, drafts: g.map((x) => ({ docId: x.d.docId, date: null })) });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1));
}

interface DraftAccess {
  shut?: { has: (docId: string) => boolean };
  blacklines: { has: (docId: string) => boolean };
  precedents?: { has: (docId: string) => boolean };
}

/** Readable current drafts and the IDs of their older versions. */
export function readableDrafts(all: DocRecord[], { shut, blacklines, precedents }: DraftAccess) {
  const earlier = new Map<string, string[]>();
  const older = new Set<string>();
  for (const { drafts: [newest, ...rest] } of families(all.map((r) => ({
    docId: r.docId, path: roomPath(r), ...(r.seen ? { seen: r.seen } : {}),
  })))) {
    const ids = rest.map((d) => d.docId);
    earlier.set(newest.docId, ids);
    for (const id of ids) older.add(id);
  }
  const docs = all.filter((r) => !shut?.has(r.docId) && !blacklines.has(r.docId) && !older.has(r.docId)
    && !(precedents?.has(r.docId) ?? inPrecedents(roomPath(r))));
  return { docs, earlier };
}

/** an explicit version mark in a file name: v3, v.3, v3.1, version 3, draft 3, rev 3, Rev A (a letter only after "rev"; a number of one or two digits) */
export const MARK = /(?:^|[\s_(\[-])(?:(v|ver|version|draft|rev|revision)\.?[\s_-]?(\d+(?:\.\d+)*)|(rev|revision)\.?[\s_-]?([A-Z]))(?=$|[\s_)\].-])/;
/**
 * A file name's version mark, as numbers to compare (a letter A is 1, B is 2), and the name with the mark taken off, or
 * null when it has none. The last mark in the name counts ("SPA v2 draft 3": draft 3).
 */
export function versionOf(name: string): { base: string; mark: number[] } | null {
  const stem = name.replace(/\.[a-z0-9]{1,5}$/i, '');
  let m: RegExpExecArray | null = null; const re = new RegExp(MARK.source, 'gi');
  for (let x = re.exec(stem); x; x = re.exec(stem)) { if ((x[4] && !/^[A-Z]$/.test(x[4])) || (x[2] && x[2].split('.')[0].length > 2)) { re.lastIndex = x.index + 1; continue; } m = x; re.lastIndex = x.index + 1; }   // a letter mark only in capitals ("Rev A", not "rev a"); a number of three digits or more is a model or a year ("V150", "Draft 2025"), not a version
  if (!m) return null;
  const mark = m[2] ? m[2].split('.').map(Number) : [m[4].charCodeAt(0) - 64];
  const base = `${stem.slice(0, m.index)} ${stem.slice(m.index + m[0].length)}`.replace(/[\s_()[\].-]+/g, ' ').trim().toLowerCase();
  return base ? { base, mark } : null;
}
/** order of two version marks: 10 after 9, 2.1 after 2 */
function compareMarks(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? 0) - (b[i] ?? 0); if (d) return d; }
  return 0;
}
