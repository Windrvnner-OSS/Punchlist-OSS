import { markerPieces } from '../domain/cite';
import type { Source } from '../domain/model';

type ClipSource = Pick<Source, 'docId' | 'loc'>;
export type CitedClip = { text: string; sources: ClipSource[] };

/** a copied passage as it came back from the clipboard, or null when it is missing or not one of ours */
export function readClip(raw: string): CitedClip | null {
  try {
    const clip = raw ? JSON.parse(raw) : null;
    const sourcesOk = Array.isArray(clip?.sources)
      && clip.sources.every((x: ClipSource) => typeof x?.docId === 'string' && typeof x?.loc === 'string');
    return typeof clip?.text === 'string' && sourcesOk ? clip : null;
  } catch {
    return null;
  }
}

/** A copied passage's markers numbered for this finding's sources. One naming a source it does not cite is left
 *  out, so a sentence never shows a source it was not cited from. */
export function clipForFinding(clip: CitedClip, sources: Source[]): string {
  let out = '';
  for (const piece of markerPieces(clip.text, clip.sources.length)) {
    const from = piece.ref ? clip.sources[piece.ref - 1] : null;
    const at = from ? sources.findIndex((x) => x.docId === from.docId && x.loc === from.loc) : -1;
    if (!from) out += piece.text;
    else if (at >= 0) out += `[${at + 1}]`;
    else out = out.replace(/[ \t]+$/, '');   // the space before a marker left out goes with it
  }
  return out;
}
