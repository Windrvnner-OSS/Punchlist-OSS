import { type Cited, cited, type Piece, plainCited } from './citedValue';

/** Move attached evidence with its preceding word without treating typed characters as citations (#1215). */
export function carryCites(stored: Cited, typed: string): Cited {
  if (typeof stored === 'string') return typed;
  const originalWords = [...plainCited(stored).matchAll(/\S+/g)];
  const typedWords = [...typed.matchAll(/\S+/g)];
  if (originalWords.length !== typedWords.length) return typed;
  if (originalWords.some((word, index) => word[0] !== typedWords[index][0])) return typed;

  const pieces: Piece[] = [];
  let originalOffset = 0;
  let typedOffset = 0;
  let wordCount = 0;
  for (const part of stored) {
    if (typeof part === 'string') {
      originalOffset += part.length;
      continue;
    }
    // A point inside a word moves to its end. A point at its start belongs to the previous word.
    while (wordCount < originalWords.length && originalWords[wordCount].index < originalOffset) {
      wordCount++;
    }
    const anchor = typedWords[wordCount - 1];
    const end = anchor ? anchor.index + anchor[0].length : 0;
    pieces.push(typed.slice(typedOffset, end), part);
    typedOffset = end;
  }
  pieces.push(typed.slice(typedOffset));
  return cited(pieces);
}
