import { attribute, completeElements, elements, openingTags, relatedPart, RELATIONSHIP, XML_PREFIX } from './officeXml';

export type XMLText = (xml: string, textTag: string, paraTag: string, preserve?: boolean) => string;

const COMMENT = new RegExp(`<${XML_PREFIX}comment\\b[^>]*>([\\s\\S]*?)</${XML_PREFIX}comment\\s*>`, 'g');
const NOTE_BODY = new RegExp(`<${XML_PREFIX}ph\\b[^>]*\\btype\\s*=\\s*["']body["']`);

export const PRESENTATION = 'ppt/presentation.xml';
export const PRESENTATION_RELS = 'ppt/_rels/presentation.xml.rels';
const NOTES_PART = /^ppt\/(?:notesSlides\/notesSlide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels)$/;

export const notePart = (name: string): boolean =>
  name === PRESENTATION || name === PRESENTATION_RELS || NOTES_PART.test(name);

export interface SpeakerNote { slide: number; text: string }

/** Each entry in the Word comments part has its own text, including replies (#1780). */
export function wordComments(xml: string, textOf: XMLText): string[] {
  return Array.from(xml.matchAll(COMMENT),
    (comment) => textOf(comment[1], 'w:t', 'w:p', true).replace(/\n$/, ''));
}

function noteTarget(xml: string): string | undefined {
  for (const [relationship] of xml.matchAll(RELATIONSHIP)) {
    if (/\bType\s*=\s*["'][^"']*\/notesSlide["']/.test(relationship)) {
      const target = relatedPart(relationship, '/ppt/slides');
      if (!target) throw new Error('A PowerPoint speaker notes relationship has no target');
      return target;
    }
  }
}

/** The slide part number can differ from its position after slides are moved or deleted (#1781). */
export function slideOrdinals(parts: ReadonlyMap<string, Buffer>) {
  const presentation = parts.get(PRESENTATION)?.toString('utf8');
  const relationships = parts.get(PRESENTATION_RELS)?.toString('utf8');
  if (presentation === undefined || relationships === undefined) return undefined;
  const targets = new Map<string, string>();
  for (const [relationship] of relationships.matchAll(RELATIONSHIP)) {
    const id = attribute(relationship, 'Id');
    const target = relatedPart(relationship, '/ppt');
    if (id && target) targets.set(id, target);
  }
  const paths = new Map<string, number>();
  const ids = new Map<string, number>();
  let ordinal = 0;
  const slideList = elements(presentation, 'sldIdLst').next().value?.[2] ?? '';
  for (const [slide] of openingTags(slideList, 'sldId')) {
    ordinal++;
    const rel = /\s[\w.-]+:id\s*=\s*["']([^"']+)["']/.exec(slide)?.[1];
    const target = rel && targets.get(rel);
    if (target) paths.set(target, ordinal);
    const id = attribute(slide, 'id');
    if (id) ids.set(id, ordinal);
  }
  return { paths, ids };
}

/** The notes part is linked to its slide, and the body placeholder holds the speaker's text (#1781). */
export function notesFromParts(parts: ReadonlyMap<string, Buffer>, textOf: XMLText): SpeakerNote[] {
  const notes: SpeakerNote[] = [];
  const ordinals = slideOrdinals(parts);
  for (const [name, relationships] of parts) {
    const partNumber = /^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/.exec(name)?.[1];
    if (!partNumber) continue;
    const slide = ordinals ? ordinals.paths.get(`ppt/slides/slide${partNumber}.xml`) : Number(partNumber);
    if (slide === undefined) continue;
    const target = noteTarget(relationships.toString('utf8'));
    if (!target) continue;
    const xml = parts.get(target)?.toString('utf8');
    if (!xml) throw new Error('A PowerPoint speaker notes part is missing');
    const bodies = completeElements(xml, 'sp').map(([shape]) => shape)
      .filter((shape) => NOTE_BODY.test(shape))
      .map((shape) => textOf(shape, 'a:t', 'a:p', true).replace(/\n$/, ''));
    const text = bodies.join('\n');
    if (text.trim()) notes.push({ slide, text });
  }
  return notes.sort((left, right) => left.slide - right.slide);
}
