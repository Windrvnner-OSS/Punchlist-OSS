import { markerPieces, withoutAbsentMarkers } from '../domain/cite';
import { graphemes } from '../domain/graphemes';
import { TEXT_MAX } from '../domain/importExport';

/** Replacing a selection frees the space its stored text occupied. */
export function citedRoom(text: string, selected: string): number {
  return Math.max(0, TEXT_MAX - text.length + selected.length);
}

/**
 * what the box still has room for: whole characters only, so a letter or an emoji is never cut in half, and no
 * citation divided: one cut short is left out, while any other bracket (a literal "[" or "[1") stays (#343)
 */
export function fitTo(markedText: string, room: number, sourceCount: number): string {
  const text = withoutAbsentMarkers(markedText);
  if (text.length <= room) return text;
  let end = 0;
  for (const letter of graphemes(text)) {
    if (end + letter.length > room) break;
    end += letter.length;
  }
  let start = 0;
  for (const piece of markerPieces(text, sourceCount)) {
    if (start + piece.text.length > end) return text.slice(0, piece.ref ? start : end);
    start += piece.text.length;
  }
  return text.slice(0, end);
}

/** A trailing break uses the browser's own line break so the next keystroke starts a new line. */
export function planCitedInsert(text: string, room: number, sourceCount: number) {
  const fitted = fitTo(text.replace(/\r\n?/g, '\n'), room, sourceCount);
  const words = fitted.replace(/\n+$/, '');
  return { words, trailingBreak: fitted.length > words.length };
}
