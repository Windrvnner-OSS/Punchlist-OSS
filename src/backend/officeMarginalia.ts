import { DRAWING, PRESENTATION, WORD } from './ooxmlNames';
import { annotationText } from './officeBody';
import { relationships, relationshipsPart, type PartLink } from './ooxmlPackage';
import { namedXml, readSmallXml, xmlAttribute, xmlChildren, xmlDescendants } from './xmlStream';

export interface SlideLink extends PartLink { slide: number }

export interface SpeakerNote { slide: number; text: string }

/** Each entry in the Word comments part has its own text, including replies (#1780). */
export function wordComments(xml: string): string[] {
  const root = readSmallXml(xml);
  if (!namedXml(root, WORD, 'comments')) throw new Error('Unknown Word comments root');
  return xmlChildren(root, WORD, 'comment').map((comment) => annotationText(comment, WORD));
}

export function* slideLinks(parts: ReadonlyMap<string, Buffer>, owners: string[]): Generator<SlideLink> {
  for (const [index, owner] of owners.entries()) {
    const xml = parts.get(relationshipsPart(owner))?.toString('utf8');
    for (const link of relationships(xml, owner).values()) yield { ...link, slide: index + 1 };
  }
}

/** Only the body placeholder holds the speaker's text (#1781). */
function speakerText(xml: string): string {
  const root = readSmallXml(xml);
  if (!namedXml(root, PRESENTATION, 'notes')) throw new Error('Unknown PowerPoint notes root');
  const bodies = [...xmlDescendants(root, PRESENTATION, 'sp')].filter((shape) =>
    [...xmlDescendants(shape, PRESENTATION, 'ph')].some(({ tag }) => xmlAttribute(tag, '', 'type') === 'body'));
  return bodies.map((shape) => annotationText(shape, DRAWING)).join('\n');
}

export function notesFromParts(parts: ReadonlyMap<string, Buffer>, links: SlideLink[]): SpeakerNote[] {
  const notes: SpeakerNote[] = [];
  for (const { type, target, slide } of links) {
    if (type !== 'notesSlide') continue;
    const xml = parts.get(target)?.toString('utf8');
    if (xml === undefined) throw new Error(`A PowerPoint speaker notes part is missing: ${target}`);
    const text = speakerText(xml);
    if (text.trim()) notes.push({ slide, text });
  }
  return notes.sort((left, right) => left.slide - right.slide);
}
