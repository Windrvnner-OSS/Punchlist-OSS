/**
 * Document families group drafts of the same document (#1801).
 *
 * Same-name files in two or more dated sibling folders form a family.
 * Undated siblings and distinct reporting periods stay independent.
 * Versions in one folder form a family when they have explicit marks (v3, version 3, draft 3, rev 3, Rev A).
 * Byte-identical copies are already one document. Links can override the automatic grouping and choose a current
 * draft. The order of the drafts carries no meaning.
 *
 * Dates are read month first, as en-US writes them (03-04-2026 is March 4); a date that is valid only day first
 * (13-04-2026) is read that way. Nothing here asks a model.
 */
import { control } from '../control';
import { dateIn, dateInReportTitle, MONTH_NAME, monthOf, periodDate } from './documentDates';
import { nameAlternatives, namedRelation } from './documentRelations';
import { applyFamilyLinks, type LinkRead } from './familyLinks';
import { fold, tokens } from './words';

export { folderDate } from './documentDates';

/** A document's id and path inside the data room, including documents the journal still holds after they are gone. */
export interface Draft { docId: string; path: string; gone?: boolean }
export interface FamilyDraft {
  docId: string;
  path: string;
  name: string;
  folder: string;
  date: string | null;
  gone: boolean;
  current: boolean;
}
export interface Family {
  name: string;
  drafts: FamilyDraft[];
  linked: boolean;
  chosen: boolean;
  /** The explicitly selected id, even when that draft is gone. */
  selectedDocId: string | null;
}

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
  const words = titleWords(name);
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
  const context = dirs.reverse().map((folder) => documentTitle(folder))
    .find((folder) => folder.kind === 'record' && folder.cadence);
  if (title.kind === 'record') return context?.cadence;
  return context && !titleWords(stem).match(instrumentAliases) ? title.cadence ?? context.cadence : undefined;
}

/** First calendar date of the reporting period, used to group drafts of the same report. */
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

/** Use the matched period in the title to identify drafts of the same report. */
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
  const filingStage = label.match(filingNote)?.[0] === label;
  return filingStage ? '' : label.toLowerCase();
}

/** The draft name, period and asset label of a report in a dated folder (#432). */
function datedReport(parts: string[], dated: NonNullable<ReturnType<typeof dateIn>>) {
  const file = parts[parts.length - 1];
  const stem = file.replace(/\.[a-z0-9]{1,5}$/i, '');
  const cadence = reportCadence(stem, parts.slice(0, -1));
  if (!cadence) return undefined;
  const title = periodInTitle(stem, cadence);
  const folder = parts[parts.length - 2];
  const filingPeriod = cadence === 'monthly' ? reportingPeriod(dated.date, cadence) : dated.date;
  return {
    draftName: `${title.name}${file.slice(stem.length)}`,
    period: title.period?.key ?? filingPeriod,
    label: reportFolderLabel(folder, dated, cadence),
  };
}

export function familyDraft(doc: Draft, date: string | null = null): FamilyDraft {
  const parts = doc.path.split(/[\\/]/).filter(Boolean);
  const name = parts.pop() ?? '';
  return { docId: doc.docId, path: doc.path, name, folder: parts.join('/'), date,
    gone: doc.gone ?? false, current: false };
}

interface DatedDraft { doc: Draft; date: string; parent: string }

/** #1801: Replacements at one path keep their gone drafts and count as one sibling folder. */
function inDistinctSiblings(drafts: readonly DatedDraft[]): boolean {
  const byFolder = new Map<string, Draft>();
  for (const { doc, parent } of drafts) {
    const previous = byFolder.get(parent);
    if (previous && (previous.path !== doc.path || (!previous.gone && !doc.gone))) return false;
    if (!previous || !doc.gone) byFolder.set(parent, doc);
  }
  return byFolder.size >= 2;
}

function datedFamilies(docs: readonly Draft[]): Family[] {
  const groups = new Map<string, DatedDraft[]>();
  for (const doc of docs) {
    const parts = doc.path.split(/[\\/]/).filter(Boolean);
    const folder = parts.at(-2) ?? '';
    const dated = dateIn(folder);
    if (!dated) continue;
    const report = datedReport(parts, dated);
    const name = `${parts.slice(0, -2).join('/')}\u0000${report?.draftName ?? parts.at(-1)}`;
    const key = (report ? `${name}\u0000${report.label}\u0000${report.period}` : name).toLowerCase();
    const siblings = groups.get(key) ?? [];
    siblings.push({ doc, date: dated.date, parent: folder.toLowerCase() });
    groups.set(key, siblings);
  }
  const out: Family[] = [];
  for (const drafts of groups.values()) {
    if (!inDistinctSiblings(drafts)) continue;
    const members = drafts.map(({ doc, date }) => familyDraft(doc, date));
    out.push(automaticFamily(members[0].name, members));
  }
  return out;
}

function automaticFamily(name: string, drafts: FamilyDraft[]): Family {
  return { name, drafts, linked: false, chosen: false, selectedDocId: null };
}

/** Only an explicit mark groups versions in one folder. */
function markedFamilies(docs: readonly Draft[], inDatedFamily: Set<string>): Family[] {
  const marked = new Map<string, { name: string; drafts: FamilyDraft[] }>();
  for (const doc of docs) {
    if (inDatedFamily.has(doc.docId)) continue;
    const draft = familyDraft(doc);
    const version = versionOf(draft.name);
    if (!version) continue;
    const key = `${draft.folder}\u0000${version.base}`.toLowerCase();
    const group = marked.get(key) ?? { name: version.base, drafts: [] };
    group.drafts.push(draft);
    marked.set(key, group);
  }
  return [...marked.values()].filter(({ drafts }) => drafts.length >= 2)
    .map(({ name, drafts }) => automaticFamily(name, drafts));
}

/** Families evidenced by dated sibling folders or explicit version marks. */
export function automaticFamilies(docs: readonly Draft[]): Family[] {
  const dated = datedFamilies(docs);
  const inDatedFamily = new Set(dated.flatMap(({ drafts }) => drafts.map(({ docId }) => docId)));
  return [...dated, ...markedFamilies(docs, inDatedFamily)];
}

export function families(docs: readonly Draft[], links: readonly LinkRead[] = []): Family[] {
  return applyFamilyLinks(automaticFamilies(docs), docs, links).families;
}
/** An explicit version mark in a file name, such as v3, v.3, v3.1, version 3, draft 3, rev 3 or Rev A. */
const MARK_START = /(?:^|[\s_(\[-])/;
const MARK_NUMBERED = /(v|ver|version|draft|rev|revision)\.?[\s_-]?(\d+(?:\.\d+)*)/;
const MARK_LETTERED = /(rev|revision)\.?[\s_-]?([A-Z])/;
const MARK_END = /(?=$|[\s_)\].-])/;
const MARK = new RegExp(
  `${MARK_START.source}(?:${MARK_NUMBERED.source}|${MARK_LETTERED.source})${MARK_END.source}`,
);
/**
 * The base name with its last explicit version mark removed, or null when it has none.
 */
export function versionOf(name: string): { base: string } | null {
  const stem = name.replace(/\.[a-z0-9]{1,5}$/i, '');
  const pattern = new RegExp(MARK.source, 'gi');
  let mark: RegExpExecArray | undefined;
  for (let match = pattern.exec(stem); match; match = pattern.exec(stem)) {
    pattern.lastIndex = match.index + 1;
    // A revision letter must be uppercase. Three or more leading digits can be a model number or a year.
    if ((match[4] && !/^[A-Z]$/.test(match[4])) || (match[2] && match[2].split('.')[0].length > 2)) continue;
    mark = match;
  }
  if (!mark) return null;
  const base = `${stem.slice(0, mark.index)} ${stem.slice(mark.index + mark[0].length)}`
    .replace(/[\s_()[\].-]+/g, ' ').trim().toLowerCase();
  return base ? { base } : null;
}
