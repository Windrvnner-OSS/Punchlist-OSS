/**
 * Document families: drafts of one agreement, ordered by when they were prepared.
 *
 * Same-name files in two or more dated sibling folders form a family, ordered by folder date.
 * Undated files and records from distinct reporting periods stay independent.
 * Versions in one folder form a family when an explicit mark (v3, version 3, draft 3, rev 3, Rev A)
 * establishes the order. Byte-identical copies are already one document.
 *
 * Dates are read month first, as en-US writes them (03-04-2026 is March 4); a date that is valid only day first
 * (13-04-2026) is read that way. Nothing here asks a model.
 */
import { control } from '../control';
import { fold, tokens } from './words';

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
export const MONTH_NAME = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?'
  + '|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTH_YEAR = new RegExp(`(?<!\\p{L})(${MONTH_NAME})\\.?[-_. ](\\d{4})(?!\\d)`, 'iu');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthOf = (w: string) => { const i = MONTHS.indexOf(w.slice(0, 3).toLowerCase()); return i < 0 || (w.length > 3 && !/^(january|february|march|april|may|june|july|august|september|sept|october|november|december)$/i.test(w)) ? 0 : i + 1; };
const valid = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
const year = (y: string) => (y.length === 2 ? 2000 + +y : +y);
const iso = (y: number, m: number, d: number) =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const foundDate = (match: RegExpExecArray, y: number, m: number, d: number) => ({
  date: iso(y, m, d), start: match.index, end: match.index + match[0].length,
});

/** The date in a folder name, along with the position of the date within its name. */
function dateIn(name: string) {
  let m = /(?<!\d)(\d{4})[-_. ]?(\d{2})[-_. ]?(\d{2})(?!\d)/.exec(name);
  if (m && valid(+m[1], +m[2], +m[3])) return foundDate(m, +m[1], +m[2], +m[3]);
  m = /(?<!\d)(\d{1,2})[-_. ](\d{1,2})[-_. ](\d{4}|\d{2})(?!\d)/.exec(name);
  if (m) {
    const y = year(m[3]);
    if (valid(y, +m[1], +m[2])) return foundDate(m, y, +m[1], +m[2]);
    if (valid(y, +m[2], +m[1])) return foundDate(m, y, +m[2], +m[1]);
  }
  m = /(?<!\p{L})(\p{L}{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})(?!\d)/iu.exec(name);
  if (m && monthOf(m[1]) && valid(+m[3], monthOf(m[1]), +m[2])) return foundDate(m, +m[3], monthOf(m[1]), +m[2]);
  m = /(?<!\d)(\d{1,2})(?:st|nd|rd|th)? (\p{L}{3,9})\.?,? (\d{4})(?!\d)/iu.exec(name);
  if (m && monthOf(m[2]) && valid(+m[3], monthOf(m[2]), +m[1])) return foundDate(m, +m[3], monthOf(m[2]), +m[1]);
  m = MONTH_YEAR.exec(name);
  if (m && monthOf(m[1])) return foundDate(m, +m[2], monthOf(m[1]), 1);
  m = /(?<!\d)(\d{4})[-_.](\d{2})(?!\d|[-_.]\d)/.exec(name);
  if (m && +m[2] >= 1 && +m[2] <= 12) return foundDate(m, +m[1], +m[2], 1);
  return null;
}

/** The date in a folder name, as YYYY-MM-DD (a month alone counts as its first day), or null. */
export const folderDate = (name: string): string | null => dateIn(name)?.date ?? null;

const MONTH_YY = new RegExp(`\\b(${MONTH_NAME})\\.?[\\s-](\\d{2})(?!\\d)(?![\\s,-]*(?:19|20)\\d{2})`);
const MM_YYYY = new RegExp(`(?<!\\b${MONTH_NAME}\\.?[\\s-])\\b(\\d{1,2})[-/]((?:19|20)\\d{2})\\b`);
/** The calendar period explicitly named in a record or folder, shared with core-series ordering. */
export function periodDate(
  name: string, options: { twoDigitYear?: boolean; filingYear?: number; yearMayBePeriod?: boolean } = {},
): string {
  const { twoDigitYear, filingYear, yearMayBePeriod = true } = options;
  const date = folderDate(name);
  if (date) return date;
  const lower = name.toLowerCase().replaceAll('_', ' ');
  const shortMonth = twoDigitYear || filingYear !== undefined ? MONTH_YY.exec(lower) : null;
  if (shortMonth) {
    const namedYear = year(shortMonth[2]);
    // Without series evidence, a short year needs the filing year or the preceding one.
    if (twoDigitYear || filingYear === namedYear || filingYear === namedYear + 1) {
      return iso(namedYear, monthOf(shortMonth[1]), 1);
    }
  }
  const quarter = /\b(?:q([1-4])[\s-]*((?:19|20)\d{2})|((?:19|20)\d{2})[\s-]*q([1-4]))\b/.exec(lower);
  if (quarter) return iso(Number(quarter[2] ?? quarter[3]), (Number(quarter[1] ?? quarter[4]) - 1) * 3 + 1, 1);
  const half = /\bh([12])[\s-]*((?:19|20)\d{2})\b/.exec(lower);
  if (half) return iso(Number(half[2]), half[1] === '1' ? 1 : 7, 1);
  const month = MM_YYYY.exec(lower);
  if (month && +month[1] >= 1 && +month[1] <= 12) return iso(+month[2], +month[1], 1);
  if (!yearMayBePeriod) return '';
  const annual = /\bfy\s?((?:19|20)?\d{2})\b/.exec(lower) ?? /\b((?:19|20)\d{2})\b/.exec(lower);
  return annual ? iso(year(annual[1]), 12, 31) : '';
}

/** what families need of a document: its id, its path inside the data room (folders and name), and when the app first saw it */
export interface Draft { docId: string; path: string; seen?: string }
/** one family: its drafts, newest first, each with the date read from its folder, if any */
export interface Family { name: string; drafts: { docId: string; date: string | null }[] }

export const DRAFT_STATUS =
  /\b(execution version|executed version|conformed copy|executed|signed|conformed|final|clean)\b/gi;
const CADENCE = /\b(daily|weekly|monthly|quarterly|annual|yearly)\b/;
const nameWords = (name: string) => tokens(name).map(fold).join(' ');
const recordKinds = control.lists.seriesWords.map(nameWords);
const instrumentKinds = control.lists.instrumentWords.map(nameWords);
const hasKind = (name: string, kinds: string[]) => kinds.some((kind) => ` ${name} `.includes(` ${kind} `));
const agreementNames = control.lists.synonyms
  .map((group) => group.map(nameWords))
  .filter((group) => group.some((name) => hasKind(name, instrumentKinds)))
  .flat();
const relationKinds = control.lists.relationWords.map(nameWords);

/** Which calendar period a dated folder represents for a periodic record (#432). */
function reportingPeriod(date: string, cadence: string): string {
  if (cadence === 'annual' || cadence === 'yearly') return date.slice(0, 4);
  if (cadence === 'quarterly') return `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
  if (cadence === 'monthly') return date.slice(0, 7);
  if (cadence === 'weekly') {
    const day = new Date(date);
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    return day.toISOString().slice(0, 10);
  }
  return date;
}

/**
 * Periodic records form draft families only within the same reporting period and asset (#432).
 * A period named in the file takes precedence over the folder date, which can be a later filing date.
 */
function reportGroup(parts: string[], dated: NonNullable<ReturnType<typeof dateIn>>): string {
  const filename = parts.at(-1)!;
  const file = filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  const name = nameWords(file);
  const recordNamed = hasKind(name, recordKinds);
  // A named report can discuss other instruments. An agreement title still identifies the agreement itself.
  const title = (versionOf(filename)?.base ?? name).split(/ (?:on|about|for|of) /, 1)[0];
  if (/\b(?:agreement|contract|deed)$/.test(title.replace(DRAFT_STATUS, ' ').trim())) return '';
  if (!recordNamed && hasKind(name, instrumentKinds)) return '';
  const contexts = parts.slice(0, -1).reverse().map(nameWords);
  const context = contexts.find((words) => CADENCE.test(words)) ?? '';
  const interval = (CADENCE.exec(name) ?? CADENCE.exec(context))?.[1];
  if (!interval) return '';
  // A reporting folder can identify an otherwise unnamed report, unless its filename identifies an agreement or part.
  if (!recordNamed) {
    if (!hasKind(context, recordKinds) || hasKind(name, agreementNames) || hasKind(name, relationKinds)) return '';
  }
  const folder = parts.at(-2)!;
  const named = periodDate(file, {
    yearMayBePeriod: interval === 'annual' || interval === 'yearly',
    filingYear: interval === 'monthly' ? Number(dated.date.slice(0, 4)) : undefined,
  });
  const period = reportingPeriod(named || dated.date, interval);
  const before = folder.slice(0, dated.start).trimEnd();
  const after = folder.slice(dated.end).trimStart();
  return `\u0000${interval}\u0000${period}\u0000${before}\u0000${after}`;
}

/** Compare paths and identifiers the same way on every PC. */
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Families evidenced by dated sibling folders or explicit version marks. */
export function families(docs: Draft[]): Family[] {
  const groups = new Map<string, (Draft & { date: string })[]>();
  // Another project's document is never a draft of this deal's.
  docs = docs.filter((d) => !inPrecedents(d.path));
  for (const doc of docs) {
    const parts = doc.path.split(/[\\/]/).filter(Boolean);
    const folder = parts.at(-2);
    const dated = folder ? dateIn(folder) : null;
    if (!dated) continue;
    const siblingName = `${parts.slice(0, -2).join('/')}\u0000${parts.at(-1)}`;
    const key = `${siblingName}${reportGroup(parts, dated)}`.toLowerCase();
    const siblings = groups.get(key) ?? [];
    siblings.push({ ...doc, date: dated.date });
    groups.set(key, siblings);
  }
  const out: Family[] = [];
  for (const drafts of groups.values()) {
    if (drafts.length < 2) continue;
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
