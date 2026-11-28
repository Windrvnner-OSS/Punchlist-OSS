/**
 * Blacklines: PDFs a comparison tool made of two drafts, with the changes marked.
 *
 * A PDF is a blackline when its name says so (blackline, redline). Weaker words such as "comparison",
 * or a name with two drafts and "vs" between them, need a matching draft beside the PDF.
 * Its clean draft is the matching file beside it, or the newest draft of a matching family.
 * If more than one file would do, the clean draft is unclear. With no match, the blackline stands alone.
 */
import { families, roomPath, inPrecedents, versionOf, type Family } from './families';
import { indexWords } from './words';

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
/**
 * The names a blackline's clean draft may have, the likelier first: the name without the blackline words, then, when
 * the blackline word is followed straight away by what joins two drafts ("SPA v3 Redline to SPA v2"), the draft before
 * it, the newer. A "to" anywhere else is part of a title ("Exhibit A to SPA redline") and splits nothing.
 */
const wants = (name: string) => {
  const w = stripped(name); const b = base(name); const m = b.match(NAMED); if (!m || m.index === undefined) return [w];
  const before = b.slice(0, m.index + m[0].length - m[1].length).trim(); const after = b.slice(m.index + m[0].length);
  return before && /^\s+(?:to|vs|versus|against)\s+\S/i.test(after) ? [w, before] : [w];
};

/**
 * a name's first index word, numbers and short words included, filler words left out (#1220): both sides of
 * "A vs B" share it when they are two drafts of one document
 */
const head = (folded: string) => indexWords(folded)[0];
/** whether two folded names share a first index word; names with only filler words share none (#1224) */
const shareHead = (a: string, b: string) => head(a) !== undefined && head(a) === head(b);

/** what blacklines need of a document: its id, name, place in the data room, and when first seen */
export interface BlacklineDoc {
  docId: string;
  name: string;
  folder: string;
  rel: string;
  seen?: string;
  /** the other places the same file is in */
  copies?: { folder: string; rel: string; name?: string }[];
}

/**
 * Whether a document is another project's (docs/other-project-documents-design.md): every place it is in runs through a
 * precedents folder. A precedent copied into a working folder, or this deal's executed agreement also filed in Precedents,
 * is somewhere else too, so it is this deal's own. Names and paths only, so every PC says the same.
 */
export const otherProject = (d: { folder: string; rel: string; name?: string; copies?: { folder: string; rel: string; name?: string }[] }) => [d, ...(d.copies ?? [])].every((p) => inPrecedents(roomPath(p)));

/** whether a document is a blackline: a PDF explicitly named as a blackline */
export const isBlackline = (d: { name: string }) => PDF.test(d.name) && NAMED.test(base(d.name));

/**
 * The fallback is unclear if a separate file matches the name of a dated family (#433).
 * A family order establishes priority only among its own members.
 */
function familyCleanDraft(families: Family[], candidates: BlacklineDoc[]): string | null {
  if (families.length !== 1) return null;
  const [newest, ...earlier] = families[0].drafts;
  if (newest.date === null) return newest.docId;
  const members = new Set([newest, ...earlier].map((draft) => draft.docId));
  return candidates.some((doc) => !members.has(doc.docId)) ? null : newest.docId;
}

/**
 * Each blackline among these documents, by id, with its clean draft's id; null when which one is not clear; false when
 * its name finds none (a standalone blackline, read on its own). Documents that are not blacklines
 * are left out:
 * what is in the map is a blackline.
 */
export function cleanDrafts(docs: BlacklineDoc[]): Map<string, string | null | false> {
  const out = new Map<string, string | null | false>(); const lines = docs.filter(isBlackline); const maybe = docs.filter((d) => !isBlackline(d) && PDF.test(d.name) && MAYBE.test(base(d.name))); const versus = docs.filter((d) => !isBlackline(d) && PDF.test(d.name) && !MAYBE.test(base(d.name)) && VS.test(` ${base(d.name)} `))   // read as folded, so "SPA_v4_vs_SPA_v3" counts too;
  if (!lines.length && !maybe.length && !versus.length) return out;
  // another project's document is never this deal's clean draft, nor does it make one unclear
  const clean = docs.filter((d) => !isBlackline(d) && !otherProject(d)); const dirs = new Map<BlacklineDoc, string>(); const dir = (d: BlacklineDoc) => dirs.get(d) ?? (dirs.set(d, roomPath(d).split('/').slice(0, -1).join('/')), dirs.get(d)!);
  /** a document's folded name, worked out once (a data room of thousands is compared with each blackline) */
  const names = new Map<BlacklineDoc, string>(); const bn = (d: BlacklineDoc) => names.get(d) ?? (names.set(d, base(d.name)), names.get(d)!);
  const fams = families(clean.map((d) => ({ docId: d.docId, path: roomPath(d), ...(d.seen ? { seen: d.seen } : {}) })));
  /** the one of `c`, or null for none; undefined when more than one would do */
  const one = (c: BlacklineDoc[]) => (c.length === 1 ? c[0].docId : c.length ? undefined : null);
  for (const b of lines) {
    // a blackline made on another project has no clean draft in this deal: it is read on its own, as another project's
    if (otherProject(b)) { out.set(b.docId, false); continue; }
    // use the clean name beside the blackline, then look for a draft family of that name
    let found = false;
    for (const want of wants(b.name)) {
      const here = one(clean.filter((d) => dir(d) === dir(b) && bn(d) === want));
      if (here !== null) { out.set(b.docId, here ?? null); found = true; break; }
      const matching = fams.filter((family) => base(family.name) === want);
      if (matching.length) {
        out.set(b.docId, familyCleanDraft(matching, clean.filter((d) => bn(d) === want)));
        found = true;
        break;
      }
    }
    // With no clean draft by name, it stands alone, read on its own, whatever else shares a word of its name
    if (!found) out.set(b.docId, false);
  }
  // a weaker word: a blackline only when the file of its name without that word is in its folder; otherwise an ordinary document
  for (const b of maybe.filter((d) => !otherProject(d))) { const here = one(clean.filter((d) => d !== b && dir(d) === dir(b) && bn(d) === stripped(b.name, MAYBE))); if (here) out.set(b.docId, here); }
  // "A vs B": two drafts of one document, so both names share their first index word ("Doe vs Roe judgment" is a
  // case, not a blackline; numbers and short words count, filler words and plural endings do not, #1224), and A or B
  // is in its folder. A, named first, is the newer draft, as in "A redline to B", so it
  // is the clean draft when it is there; with only B there, the newer draft is missing and it is unclear (null), not
  // read against B
  for (const b of versus.filter((d) => !otherProject(d))) {
    const sides = base(b.name).split(VS).map((x) => x.trim());
    if (sides.length !== 2 || !sides[0] || !sides[1] || !shareHead(sides[0], sides[1])) continue;
    const near = clean.filter((d) => d !== b && dir(d) === dir(b));
    const a = one(near.filter((d) => bn(d) === sides[0]));
    if (a) out.set(b.docId, a); else if (a === undefined || near.some((d) => bn(d) === sides[1])) out.set(b.docId, null);
  }
  return out;
}

/** what a blackline was compared against: this deal's own earlier draft, another project's document, or not known */
export type Against = 'own' | 'other' | 'unknown';
/** words a draft's name carries that do not change which document it is: its status, and the blackline words */
const STATUS = /(?:^|\s)(?:execution version|executed|signed|conformed|final|clean|draft|black ?lines?|blacklined|red ?lines?|redlined|comparison|compared|marked up|markup)(?=\s|$)/g;
/** a draft's name as compared with another draft's: no extension, version mark, date, status word or bracket character (the words inside stay) */
const draftKey = (name: string) => {
  const v = versionOf(/\.[a-z0-9]{1,5}$/i.test(name) ? name : `${name}.x`); const b = v ? v.base : base(name);
  return b.replace(/\b\d{1,4}[-_. ]\d{1,2}[-_. ]\d{1,4}\b|\b\d{8}\b/g, ' ').replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase().replace(STATUS, ' ').replace(/\s+/g, ' ').trim();
};
/** the name a blackline's own name gives the draft it was compared against: B in "A Redline to B", "A blackline against B", "A vs B" */
const namedOriginal = (name: string): string | null => {
  const b = base(name); const m = b.match(NAMED);
  if (m && m.index !== undefined) { const after = b.slice(m.index + m[0].length).match(/^\s+(?:to|vs|versus|against)\s+(.+)$/i); if (after) return after[1]; }
  const sides = ` ${b} `.split(VS).map((x) => x.trim()); return sides.length === 2 && sides[0] && sides[1] ? sides[1] : null;
};

/**
 * What each blackline was compared against, from names and paths (docs/other-project-documents-design.md).
 * "other": the blackline or the original it names belongs to another project (in a precedents folder).
 * "own": the original is a draft of the same document as the clean draft ("SPA v3 Redline to SPA v2").
 * "unknown": the comparison lacks a named original of the same document or a known clean draft.
 * `pairs` comes from `cleanDrafts` of the same documents.
 */
export function againstOf(docs: BlacklineDoc[], pairs: Map<string, string | null | false>): Map<string, Against> {
  const out = new Map<string, Against>(); if (!pairs.size) return out;
  const byId = new Map(docs.map((d) => [d.docId, d])); const fams = families(docs.filter((d) => !pairs.has(d.docId)).map((d) => ({ docId: d.docId, path: roomPath(d), ...(d.seen ? { seen: d.seen } : {}) })));
  const famOf = new Map<string, string[]>(); for (const f of fams) for (const x of f.drafts) famOf.set(x.docId, f.drafts.map((y) => y.docId));
  /** this deal's documents that are not blacklines, by their folded name, so an original is looked up once */
  const byBase = new Map<string, BlacklineDoc[]>(); for (const d of docs) if (!pairs.has(d.docId)) { const k = base(d.name); const l = byBase.get(k) ?? []; l.push(d); byBase.set(k, l); }
  for (const [id, c] of pairs) {
    const b = byId.get(id); if (!b) continue;
    if (otherProject(b)) { out.set(id, 'other'); continue; }
    const name = namedOriginal(b.name);
    const here = name ? (byBase.get(base(name)) ?? []) : [];
    if (here.length && here.every(otherProject)) {
      out.set(id, 'other');
      continue;
    }
    const clean = c ? byId.get(c) : undefined;
    if (!clean || !name) { out.set(id, 'unknown'); continue; }
    // own: the original is a draft of the clean draft's document, by its family or by its name once marks, dates and status words are off
    const sameFamily = here.some((d) => famOf.get(clean.docId)?.includes(d.docId));
    out.set(id, sameFamily || (draftKey(name) !== '' && draftKey(name) === draftKey(clean.name)) ? 'own' : 'unknown');
  }
  return out;
}
