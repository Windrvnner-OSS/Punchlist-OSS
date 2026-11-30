/**
 * The short names a deal's own file paths spell out (`shortNamesIn`), used when `search.builtInSynonyms` is on.
 * Nothing here asks a model.
 */

/** words left out when the initials of a phrase are read: "engineering, procurement and construction" is EPC */
const JOINS = new Set(['and', 'of', 'the', 'for', 'to', 'in', 'on', 'a', 'an']);
/**
 * Short names the deal's own paths spell out, with no model: an abbreviation in capitals whose letters are
 * the initials, one per word, of a phrase in the same folder or file name ("Power Purchase Agreement (PPA)",
 * "PPA - Power Purchase
 * Agreement.pdf"). Joining words (and, of) are skipped. A path with no lower-case letter is not read.
 */
export function shortNamesIn(paths: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  // both forms in one folder or file name: a phrase in another part of the path
  // ("Project Proseware Acquisition/PPA.pdf") is not what it stands for
  for (const path of paths) for (const seg of /\p{Ll}/u.test(path) ? path.split(/[\\/]/) : []) {
    const found = seg.match(/(?<![A-Za-z0-9&])[A-Z][A-Z&]{1,7}(?![A-Za-z0-9&])/g) ?? [];
    const abbrevs = [...new Set(found)].filter((a) => a.replace(/&/g, '').length >= 2);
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
