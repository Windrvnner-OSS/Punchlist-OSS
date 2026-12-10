import { sameWords } from './importExport';
import { type Cited, cited, type Piece, plainCited } from './citedValue';

/** Move evidence with its preceding word on a spacing-only edit, or return undefined for new words (#1215). */
export function carryCites(stored: Cited, typed: string): Cited | undefined {
  const plain = plainCited(stored);
  if (!sameWords(plain, typed)) return undefined;
  if (typeof stored === 'string') return typed;
  const originalWords = [...plain.matchAll(/\S+/g)];
  const typedWords = [...typed.matchAll(/\S+/g)];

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
