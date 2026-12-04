import { markerPieces } from '../domain/cite';
import type { Source } from '../domain/model';

type ClipSource = Pick<Source, 'docId' | 'loc'>;
export type CitedClip = { text: string; sources: ClipSource[] };

function isClipSource(source: unknown): source is ClipSource {
  return typeof source === 'object' && source !== null
    && 'docId' in source && typeof source.docId === 'string'
    && 'loc' in source && typeof source.loc === 'string';
}

/** A copied passage as it came back from the clipboard, or null when it is missing or not one of ours. */
export function readClip(raw: string): CitedClip | null {
  try {
    const clip: unknown = raw ? JSON.parse(raw) : null;
    if (typeof clip !== 'object' || clip === null || !('text' in clip) || typeof clip.text !== 'string'
      || !('sources' in clip) || !Array.isArray(clip.sources)) return null;
    const sources: unknown[] = clip.sources;
    return sources.every(isClipSource) ? { text: clip.text, sources } : null;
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
