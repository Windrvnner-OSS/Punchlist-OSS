import path from 'node:path';

type XMLText = (xml: string, textTag: string, paraTag: string, preserve?: boolean) => string;

const PRESENTATION = 'ppt/presentation.xml';
const PRESENTATION_RELS = 'ppt/_rels/presentation.xml.rels';
const NOTES_PART = /^ppt\/(?:notesSlides\/notesSlide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels)$/;

export const notePart = (name: string): boolean =>
  name === PRESENTATION || name === PRESENTATION_RELS || NOTES_PART.test(name);

export interface SpeakerNote { slide: number; text: string }

/** Each entry in the Word comments part has its own text, including replies (#1780). */
export function wordComments(xml: string, textOf: XMLText): string[] {
  return Array.from(xml.matchAll(/<w:comment\b[^>]*>([\s\S]*?)<\/w:comment>/g),
    (comment) => textOf(comment[1], 'w:t', 'w:p', true).replace(/\n$/, ''));
}

function relatedPart(relationship: string, from: string): string | undefined {
  const target = /\bTarget=["']([^"']+)["']/.exec(relationship)?.[1];
  return target && path.posix.resolve(from, target).slice(1);
}

function noteTarget(xml: string): string | undefined {
  for (const [relationship] of xml.matchAll(/<Relationship\s[^>]*>/g)) {
    if (/\bType=["'][^"']*\/notesSlide["']/.test(relationship)) {
      return relatedPart(relationship, '/ppt/slides');
    }
  }
}

/** The slide part number can differ from its position after slides are moved or deleted (#1781). */
function slideOrdinals(parts: ReadonlyMap<string, Buffer>): Map<string, number> | undefined {
  const presentation = parts.get(PRESENTATION)?.toString('utf8');
  const relationships = parts.get(PRESENTATION_RELS)?.toString('utf8');
  if (presentation === undefined || relationships === undefined) return undefined;
  const targets = new Map<string, string>();
  for (const [relationship] of relationships.matchAll(/<Relationship\s[^>]*>/g)) {
    const id = /\sId=["']([^"']+)["']/.exec(relationship)?.[1];
    const target = relatedPart(relationship, '/ppt');
    if (id && target) targets.set(id, target);
  }
  const slides = new Map<string, number>();
  let ordinal = 0;
  for (const [, id] of presentation.matchAll(/<p:sldId\s[^>]*\br:id=["']([^"']+)["']/g)) {
    ordinal++;
    const target = targets.get(id);
    if (target) slides.set(target, ordinal);
  }
  return slides;
}

/** The notes part is linked to its slide, and the body placeholder holds the speaker's text (#1781). */
export function notesFromParts(parts: ReadonlyMap<string, Buffer>, textOf: XMLText): SpeakerNote[] {
  const notes: SpeakerNote[] = [];
  const ordinals = slideOrdinals(parts);
  for (const [name, relationships] of parts) {
    const partNumber = /^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/.exec(name)?.[1];
    if (!partNumber) continue;
    const slide = ordinals ? ordinals.get(`ppt/slides/slide${partNumber}.xml`) : Number(partNumber);
    if (slide === undefined) continue;
    const target = noteTarget(relationships.toString('utf8'));
    const xml = target && parts.get(target)?.toString('utf8');
    if (!xml) continue;
    const bodies = Array.from(xml.matchAll(/<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g), ([shape]) => shape)
      .filter((shape) => /<p:ph\b[^>]*\btype=["']body["']/.test(shape))
      .map((shape) => textOf(shape, 'a:t', 'a:p', true).replace(/\n$/, ''));
    const text = bodies.join('\n');
    if (text.trim()) notes.push({ slide, text });
  }
  return notes.sort((left, right) => left.slide - right.slide);
}
