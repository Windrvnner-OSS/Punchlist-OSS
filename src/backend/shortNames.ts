/**
 * The short names a deal's own file paths spell out (`shortNamesIn`), used when `search.builtInSynonyms` is on.
 * Nothing here asks a model.
 */

/** words left out when the initials of a phrase are read: "engineering, procurement and construction" is EPC */
const JOINS = new Set(['and', 'of', 'the', 'for', 'to', 'in', 'on', 'a', 'an']);
/**
 * Short names the deal's own paths spell out, with no model: an abbreviation in capitals whose letters are
 * the initials, one per word, of a phrase in the same folder or file name ("Power Purchase Agreement (PPA)",
 * "PPA - Power Purchase Agreement.pdf"). Joining words (and, of) are skipped. A path with no lower-case letter is
 * not read.
 */
export function shortNamesIn(paths: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  // both forms in one folder or file name: a phrase in another part of the path
  // ("Project Proseware Acquisition/PPA.pdf") is not what it stands for
  for (const path of paths) {
    if (!/\p{Ll}/u.test(path)) continue;
    for (const seg of path.split(/[\\/]/)) learnFromSegment(seg, out);
  }
  return out;
}

/** the abbreviations one folder or file name holds: capitals of two to eight letters, each once */
function abbreviationsIn(seg: string): string[] {
  const found = seg.match(/(?<![A-Za-z0-9&])[A-Z][A-Z&]{1,7}(?![A-Za-z0-9&])/g) ?? [];
  return [...new Set(found)].filter((a) => a.replace(/&/g, '').length >= 2);
}

/** each abbreviation of `seg` not yet known, with the phrase of its initials that stands beside it in `seg` */
function learnFromSegment(seg: string, out: Record<string, string>) {
  const abbrevs = abbreviationsIn(seg);
  if (!abbrevs.length) return;
  const ws = seg.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [];
  for (const a of abbrevs) {
    if (out[a]) continue;
    const letters = a.replace(/&/g, '').toLowerCase();
    for (let start = 0; start < ws.length && !out[a]; start++) {
      if (JOINS.has(ws[start].toLowerCase()) || ws[start] === a) continue;
      const phrase = phraseFrom(ws, start, letters, a);
      if (phrase) out[a] = phrase;
    }
  }
}

/** the words from `start` whose initials are `letters` (joining words between them kept), or null when they are not */
function phraseFrom(ws: string[], start: number, letters: string, abbreviation: string): string | null {
  const phrase: string[] = [];
  let matched = 0;
  for (let j = start; j < ws.length && matched < letters.length; j++) {
    const word = ws[j];
    if (word === abbreviation) break;
    if (JOINS.has(word.toLowerCase())) {
      if (phrase.length) phrase.push(word);
      continue;
    }
    if (word[0].toLowerCase() !== letters[matched] || /^[A-Z&]+$/.test(word)) break;
    phrase.push(word);
    matched++;
  }
  return matched === letters.length && phrase.length >= 2 ? phrase.join(' ').toLowerCase() : null;
}
