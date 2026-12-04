import path from 'node:path';

type XMLText = (xml: string, textTag: string, paraTag: string, preserve?: boolean) => string;

export const NOTES_PART = /^ppt\/(?:notesSlides\/notesSlide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels)$/;

export interface SpeakerNote { slide: number; text: string }

/** Each entry in the Word comments part has its own text, including replies (#1780). */
export function wordComments(xml: string, textOf: XMLText): string[] {
  return Array.from(xml.matchAll(/<w:comment\b[^>]*>([\s\S]*?)<\/w:comment>/g),
    (comment) => textOf(comment[1], 'w:t', 'w:p', true).replace(/\n$/, ''));
}

function noteTarget(xml: string): string | undefined {
  for (const [relationship] of xml.matchAll(/<Relationship\s[^>]*>/g)) {
    if (!/\bType=["'][^"']*\/notesSlide["']/.test(relationship)) continue;
    const target = /\bTarget=["']([^"']+)["']/.exec(relationship)?.[1];
    if (target) return path.posix.resolve('/ppt/slides', target).slice(1);
  }
}

/** The notes part is linked to its slide, and the body placeholder holds the speaker's text (#1781). */
export function notesFromParts(parts: ReadonlyMap<string, Buffer>, textOf: XMLText): SpeakerNote[] {
  const notes: SpeakerNote[] = [];
  for (const [name, relationships] of parts) {
    const slide = /^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/.exec(name);
    if (!slide) continue;
    const target = noteTarget(relationships.toString('utf8'));
    const xml = target && parts.get(target)?.toString('utf8');
    if (!xml) continue;
    const bodies = Array.from(xml.matchAll(/<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g), ([shape]) => shape)
      .filter((shape) => /<p:ph\b[^>]*\btype=["']body["']/.test(shape))
      .map((shape) => textOf(shape, 'a:t', 'a:p', true).replace(/\n$/, ''));
    const text = bodies.join('\n');
    if (text.trim()) notes.push({ slide: Number(slide[1]), text });
  }
  return notes.sort((left, right) => left.slide - right.slide);
}
