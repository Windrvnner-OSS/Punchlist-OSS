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
