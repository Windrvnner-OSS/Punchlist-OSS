/**
 * Blacklines: PDFs a comparison tool made of two drafts, with the changes marked.
 *
 * A PDF is a blackline when its name says so (blackline, redline). Weaker words such as "comparison",
 * or a name with two drafts and "vs" between them, need a matching draft beside the PDF.
 * Its clean draft is an exact match or a person’s choice in a matching family.
 * If more than one file would do, the clean draft is unclear. With no match, the blackline stands alone.
 */
import { draftOf, families, familyDraft, type Family } from './families';
import type { Draft } from './families';
import type { LinkRead } from './familyLinks';
import { roomPath } from './roomPath';
import { indexWords } from './words';
import { oneLine } from '../domain/whitespace';

const PDF = /\.pdf$/i;
/** "A vs B": two drafts' names with vs (or versus) between them, as people name a comparison */
const VS = /\s(?:vs\.?|versus)\s/i;
/** the words that make a file's name a blackline's */
const NAMED = /(?:^|[^\p{L}])(black[- ]?lines?|blacklined|red[- ]?lines?|redlined)(?![\p{L}])/iu;
/** words that may name a blackline, or an ordinary report: they count only with the clean draft beside them by name */
const MAYBE = /(?:^|[^\p{L}])(comparisons?|compared|compare|mark[- ]?up|marked(?:[- ]up)?)(?![\p{L}])/iu;
/** a file name without its extension, folded for comparing */
const base = (name: string) => name.replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[()[\]\s_.-]+/g, ' ').trim().toLowerCase();
/** a blackline's name without the blackline words and what joins them, as the clean draft's would read */
const stripped = (name: string, words = NAMED) => base(name.replace(new RegExp(words.source, 'giu'), ' ').replace(/\s*(?:vs?\.?|against|to)\s*$/i, '').replace(/[\s_.-]+$/, ''));
/** Names from a named blackline, without the comparison words (#1802). */
function wants(name: string): string[] {
  const strippedName = stripped(name);
  const folded = base(name);
  const marker = folded.match(NAMED);
  if (marker?.index === undefined) return [strippedName];
  const end = marker.index + marker[0].length;
  const before = folded.slice(0, end - marker[1].length).trim();
  const after = folded.slice(end);
  return before && /^\s+(?:to|vs|versus|against)\s+\S/i.test(after) ? [strippedName, before] : [strippedName];
}

/**
 * a name's first index word, numbers and short words included, filler words left out (#1220): both sides of
 * "A vs B" share it when they are two drafts of one document
 */
const head = (folded: string) => indexWords(folded)[0];
/** whether two folded names share a first index word; names with only filler words share none (#1224) */
const shareHead = (a: string, b: string) => head(a) !== undefined && head(a) === head(b);

/** what blacklines need of a document: its id, name, and place in the data room */
export interface BlacklineDoc {
  docId: string;
  name: string;
  folder: string;
  rel: string;
  relations?: Draft['relations'];
  /** the other places the same file is in */
  copies?: { folder: string; rel: string; name?: string }[];
}

/** whether a document is a blackline: a PDF explicitly named as a blackline */
export const isBlackline = (d: { name: string }) => PDF.test(d.name) && NAMED.test(base(d.name));

function byName(docs: BlacklineDoc[]): Map<string, BlacklineDoc[]> {
  const names = new Map<string, BlacklineDoc[]>();
  for (const doc of docs) {
    const key = base(doc.name);
    const same = names.get(key) ?? [];
    same.push(doc);
    names.set(key, same);
  }
  return names;
}

/**
 * The existing comparison matcher also checks versioned drafts' base names (#1802).
 */
function byFamilyName(groups: Family[]): Map<string, Set<Family>> {
  const names = new Map<string, Set<Family>>();
  for (const family of groups) {
    const paths = [family.name, ...family.drafts.flatMap(({ name }) => {
      const version = versionOf(name);
      return version ? [name, version.base] : [name];
    })];
    for (const path of paths) {
      const key = base(path);
      const same = names.get(key) ?? new Set();
      same.add(family);
      names.set(key, same);
    }
  }
  return names;
}

type Pairs = Map<string, string | null | false>;
export type BlacklineCandidates = Map<string, Family[]>;

/** A separate same-name file makes a family fallback unclear (#433). */
function familyCleanDraft(group: Family, sameName: BlacklineDoc[]): string | null | false {
  const members = new Set(group.drafts.map(({ docId }) => docId));
  if (sameName.some(({ docId }) => !members.has(docId))) return null;
  return group.chosen ? group.selectedDocId : false;
}

function chooseClean(
  line: BlacklineDoc, names: string[], docs: Map<string, BlacklineDoc[]>, groups: Map<string, Set<Family>>,
  candidates: BlacklineCandidates, dir: (doc: BlacklineDoc) => string, onlyNearby: boolean,
): string | false | null | undefined {
  const named = names.flatMap((name) => docs.get(name) ?? []).filter((doc) => doc !== line);
  const nearby = [...new Set(named.filter((doc) => dir(doc) === dir(line)))];
  const families = [...new Set(names.flatMap((name) => [...(groups.get(name) ?? [])]))];
  const chosen = families.filter((family) => family.chosen
    && (family.linked || nearby.length !== 1));
  // a weak name is a blackline only with its clean draft nearby, whatever draft a family has chosen (#1802)
  if (onlyNearby && !nearby.length) return undefined;
  // a choice in one family does not say which family the blackline belongs to when several fit (#1802)
  if (chosen.length === 1 && families.length === 1) return familyCleanDraft(chosen[0], named);
  if (nearby.length === 1) return nearby[0].docId;
  if (families.length === 1) {
    const clean = familyCleanDraft(families[0], named);
    if (clean === false) candidates.set(line.docId, families);
    return clean;
  }
  if (nearby.length > 1 && onlyNearby) {
    const drafts = nearby.map((doc) => familyDraft(draftOf(doc)));
    candidates.set(line.docId, [{
      name: nearby.map(({ name }) => name).join(' / '), drafts, linked: false, chosen: false, selectedDocId: null,
    }]);
    return false;
  }
  return nearby.length > 1 || families.length > 1 ? null : false;
}

/** A versus name is a comparison only when an exact side is nearby and both names share their first word (#1224). */
function compareNames(name: string): string[] {
  const sides = base(name).split(VS).map((side) => side.trim());
  return sides.length === 2 && sides[0] && sides[1] && shareHead(sides[0], sides[1]) ? sides : [];
}

/** Match a clean draft, flag ambiguity, or keep a standalone blackline (#1802). */
export function cleanDrafts(
  docs: BlacklineDoc[], links: readonly LinkRead[] = [], candidates: BlacklineCandidates = new Map(),
): Pairs {
  const pairs: Pairs = new Map();
  const lines = docs.filter((doc) => PDF.test(doc.name) && (isBlackline(doc)
    || MAYBE.test(base(doc.name)) || VS.test(` ${base(doc.name)} `)));
  if (!lines.length) return pairs;
  const clean = docs.filter((doc) => !isBlackline(doc));
  const names = byName(clean);
  const drafts = clean.map((doc) => draftOf(doc));
  const groups = byFamilyName(families(drafts, links));
  const dirs = new Map<BlacklineDoc, string>();
  const dir = (doc: BlacklineDoc) => {
    if (!dirs.has(doc)) dirs.set(doc, roomPath(doc).split('/').slice(0, -1).join('/'));
    return dirs.get(doc)!;
  };
  for (const line of lines) {
    if (isBlackline(line)) {
      pairs.set(line.docId, chooseClean(line, wants(line.name), names, groups, candidates, dir, false) ?? null);
      continue;
    }
    const weak = MAYBE.test(base(line.name)) ? stripped(line.name, MAYBE) : null;
    if (weak !== null) {
      const clean = chooseClean(line, [weak], names, groups, candidates, dir, true);
      if (typeof clean === 'string' || clean === false && candidates.has(line.docId)) {
        pairs.set(line.docId, clean);
        continue;
      }
    }
    const sides = compareNames(weak ?? line.name);
    if (!sides.length) continue;
    const clean = chooseClean(line, sides, names, groups, candidates, dir, true);
    if (clean !== undefined) pairs.set(line.docId, clean);
  }
  return pairs;
}

/** what a blackline was compared against: this deal's own earlier draft, or not known */
export type Against = 'own' | 'unknown';
/** words a draft's name carries that do not change which document it is: "executed", and the blackline words */
const STATUS = new RegExp(
  '(?:^|\\s)(?:executed|black ?lines?|blacklined|red ?lines?|redlined|comparison|compared|marked up|markup)'
    + '(?=\\s|$)', 'g',
);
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
function versionOf(name: string): { base: string } | null {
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

/** a draft's name as compared with another draft's: no extension, version mark, date, status word or bracket
 * character (the words inside stay) */
const draftKey = (name: string) => {
  const v = versionOf(/\.[a-z0-9]{1,5}$/i.test(name) ? name : `${name}.x`);
  const stem = v ? v.base : base(name);
  const withoutDates = stem.replace(/\b\d{1,4}[-_. ]\d{1,2}[-_. ]\d{1,4}\b|\b\d{8}\b/g, ' ');
  const wording = oneLine(withoutDates.replace(/[()[\]]/g, ' '));
  return oneLine(wording.toLowerCase().replace(STATUS, ' '));
};
/** the name a blackline's own name gives the draft it was compared against: B in "A Redline to B", "A blackline against B", "A vs B" */
const namedOriginal = (name: string): string | null => {
  const b = base(name); const m = b.match(NAMED);
  if (m && m.index !== undefined) { const after = b.slice(m.index + m[0].length).match(/^\s+(?:to|vs|versus|against)\s+(.+)$/i); if (after) return after[1]; }
  const sides = ` ${b} `.split(VS).map((x) => x.trim()); return sides.length === 2 && sides[0] && sides[1] ? sides[1] : null;
};

/**
 * What each blackline was compared against, from names and paths.
 * "own": the original is a draft of the same document as the clean draft ("SPA v3 Redline to SPA v2").
 * "unknown": the comparison lacks a named original of the same document or a known clean draft.
 * `pairs` comes from `cleanDrafts` of the same documents.
 */
export function againstOf(docs: BlacklineDoc[], pairs: Pairs, links: readonly LinkRead[] = []): Map<string, Against> {
  const out = new Map<string, Against>(); if (!pairs.size) return out;
  const byId = new Map(docs.map((d) => [d.docId, d]));
  const own = docs.filter((d) => !pairs.has(d.docId));
  const fams = families(own.map((doc) => draftOf(doc)), links);
  const famOf = new Map<string, string[]>(); for (const f of fams) for (const x of f.drafts) famOf.set(x.docId, f.drafts.map((y) => y.docId));
  /** this deal's documents that are not blacklines, by their folded name, so an original is looked up once */
  const byBase = new Map<string, BlacklineDoc[]>(); for (const d of docs) if (!pairs.has(d.docId)) { const k = base(d.name); const l = byBase.get(k) ?? []; l.push(d); byBase.set(k, l); }
  for (const [id, c] of pairs) {
    const b = byId.get(id); if (!b) continue;
    const clean = c ? byId.get(c) : undefined;
    const sides = !isBlackline(b) ? compareNames(b.name) : [];
    const name = clean && sides.length ? sides.find((side) => side !== base(clean.name)) : namedOriginal(b.name);
    const here = name ? (byBase.get(base(name)) ?? []) : [];
    if (!clean || !name) { out.set(id, 'unknown'); continue; }
    // own: the original is a draft of the clean draft's document, by its family or by its name once version marks,
    // dates and status words are off
    const sameFamily = here.some((d) => famOf.get(clean.docId)?.includes(d.docId));
    out.set(id, sameFamily || (draftKey(name) !== '' && draftKey(name) === draftKey(clean.name)) ? 'own' : 'unknown');
  }
  return out;
}
