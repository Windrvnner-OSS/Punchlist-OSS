/** Joining words are skipped when reading initials: "engineering, procurement and construction" is EPC. */
const JOINS = new Set(['and', 'of', 'the', 'for', 'to', 'in', 'on', 'a', 'an']);

/**
 * Short names spelled out in deal paths, with the abbreviation and phrase in the same folder or file name
 * ("Power Purchase Agreement (PPA)" or "PPA - Power Purchase Agreement.pdf").
 */
export function shortNamesIn(paths: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of paths) {
    if (!/\p{Ll}/u.test(path)) continue;
    for (const segment of path.split(/[\\/]/)) {
      const capitals = segment.match(/(?<![A-Za-z0-9&])[A-Z][A-Z&]{1,7}(?![A-Za-z0-9&])/g) ?? [];
      const abbreviations = [...new Set(capitals)].filter((a) => a.replace(/&/g, '').length >= 2);
      if (!abbreviations.length) continue;
      const words = segment.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [];
      for (const abbreviation of abbreviations) {
        const letters = abbreviation.replace(/&/g, '').toLowerCase();
        if (out[abbreviation]) continue;
        for (let start = 0; start < words.length && !out[abbreviation]; start++) {
          if (JOINS.has(words[start].toLowerCase()) || words[start] === abbreviation) continue;
          const phrase: string[] = [];
          let matched = 0;
          for (let index = start; index < words.length && matched < letters.length; index++) {
            const word = words[index];
            if (word === abbreviation) break;
            if (JOINS.has(word.toLowerCase())) {
              if (phrase.length) phrase.push(word);
              continue;
            }
            if (word[0].toLowerCase() !== letters[matched] || /^[A-Z&]+$/.test(word)) break;
            phrase.push(word);
            matched++;
          }
          if (matched === letters.length && phrase.length >= 2) {
            out[abbreviation] = phrase.join(' ').toLowerCase();
          }
        }
      }
    }
  }
  return out;
}
