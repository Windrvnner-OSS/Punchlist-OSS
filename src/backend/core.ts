/**
 * The built-in synonyms library, ready to match (`compile`, `groupsIn`; used by related.ts), and the short names a
 * deal's own file paths spell out (`shortNamesIn`; used when `search.builtInSynonyms` is on). Nothing here asks a model.
 */
import { indexWords as words } from './words';   // the word index's split (#1147)

/** an abbreviation as written: capitals and digits, "O&M", a plural s */
const ABBREV = /^[A-Z][A-Z0-9&]*[A-Z0-9]s?$/;

interface Member { n: number; group: number; seq: string[]; abbrev: string | null }
/** the library ready to match: each abbreviation as written, each phrase under its first word */
export interface Library { all: Member[]; abbrevs: Map<string, Member[]>; byFirst: Map<string, Member[]> }

/** the library's members, ready to match: a phrase as its words, an abbreviation as written */
export function compile(library: string[][], filler: Set<string>): Library {
  const all: Member[] = []; const abbrevs = new Map<string, Member[]>(); const byFirst = new Map<string, Member[]>();
  const add = (map: Map<string, Member[]>, k: string, m: Member) => { const l = map.get(k) ?? []; l.push(m); map.set(k, l); };
  library.forEach((group, g) => { for (const x of group) { const t = x.trim(); if (!t) continue; const m: Member = { n: all.length, group: g, seq: words(t, filler), abbrev: ABBREV.test(t) ? t : null }; if (!m.abbrev && !m.seq.length) continue; all.push(m); if (m.abbrev) add(abbrevs, m.abbrev, m); else add(byFirst, m.seq[0], m); } });
  return { all, abbrevs, byFirst };
}

/**
 * The groups a piece of text names, with the positions of the words each phrase covers. A phrase counts only whole and in
 * order; an abbreviation only as a whole word in capitals, in a text that has lower-case letters too ("PILOT PROGRAM" is
 * not PILOT).
 */
export function groupsIn(raw: string, ws: string[], lib: Library, phrasesOnly = false, cased = /\p{Ll}/u.test(raw)): { group: number; at: number[] }[] {
  const out: { n: number; group: number; at: number[] }[] = [];
  // an abbreviation is a whole run of letters, digits and "&" (so "PPA" is not in "PPAs" or "O&M" in "BO&M")
  if (!phrasesOnly && cased) for (const run of new Set(raw.match(/[A-Za-z0-9&]+/g) ?? [])) for (const m of lib.abbrevs.get(run) ?? []) out.push({ n: m.n, group: m.group, at: [] });
  ws.forEach((w, i) => { for (const m of lib.byFirst.get(w) ?? []) if (i + m.seq.length <= ws.length && m.seq.every((x, k) => ws[i + k] === x)) out.push({ n: m.n, group: m.group, at: m.seq.map((_, k) => i + k) }); });
  return out.sort((a, b) => a.n - b.n || a.at[0] - b.at[0]).map(({ group, at }) => ({ group, at }));
}

/** words left out when the initials of a phrase are read: "engineering, procurement and construction" is EPC */
const JOINS = new Set(['and', 'of', 'the', 'for', 'to', 'in', 'on', 'a', 'an']);
/**
 * Short names the deal's own paths spell out, with no model: an abbreviation in capitals whose letters are
 * the initials, one per word, of a phrase in the same folder or file name ("Power Purchase Agreement (PPA)", "PPA - Power Purchase
 * Agreement.pdf"). Joining words (and, of) are skipped. A path with no lower-case letter is not read.
 */
export function shortNamesIn(paths: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  // both forms in one folder or file name: a phrase in another part of the path ("Project Proseware Acquisition/PPA.pdf") is not what it stands for
  for (const path of paths) for (const seg of /\p{Ll}/u.test(path) ? path.split(/[\\/]/) : []) {
    const abbrevs = [...new Set(seg.match(/(?<![A-Za-z0-9&])[A-Z][A-Z&]{1,7}(?![A-Za-z0-9&])/g) ?? [])].filter((a) => a.replace(/&/g, '').length >= 2);
    if (!abbrevs.length) continue;
    const ws = seg.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [];
    for (const a of abbrevs) {
      const letters = a.replace(/&/g, '').toLowerCase(); if (out[a]) continue;
      for (let i = 0; i < ws.length && !out[a]; i++) {
        if (JOINS.has(ws[i].toLowerCase()) || ws[i] === a) continue;
        const phrase: string[] = []; let k = 0;
        for (let j = i; j < ws.length && k < letters.length; j++) {
          const w = ws[j]; if (w === a) break;
          if (JOINS.has(w.toLowerCase())) { if (phrase.length) phrase.push(w); continue; }
          if (w[0].toLowerCase() !== letters[k] || /^[A-Z&]+$/.test(w)) break;
          phrase.push(w); k++;
        }
        if (k === letters.length && phrase.length >= 2) out[a] = phrase.join(' ').toLowerCase();
      }
    }
  }
  return out;
}
