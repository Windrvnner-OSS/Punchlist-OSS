import { PRESENTATION, PRESENTATION_RELS, slideOrdinals, type XMLText } from './officeMarginalia';
import { attribute, completeElements, elements, openingTags, relatedPart, RELATIONSHIP, xmlText } from './officeXml';

export interface DeckComment { slide: number; by: string; at: string; text: string }

const LEGACY_AUTHORS = 'ppt/commentAuthors.xml';
const MODERN_AUTHORS = 'ppt/authors.xml';
const LEGACY_PART = /^ppt\/comments\/comment[^/]*\.xml$/;
const MODERN_PART = /^ppt\/comments\/modernComment[^/]*\.xml$/;
const SLIDE_RELS = /^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/;

export function deckCommentPart(name: string): boolean {
  return name === PRESENTATION || name === PRESENTATION_RELS || name === LEGACY_AUTHORS || name === MODERN_AUTHORS
    || SLIDE_RELS.test(name) || LEGACY_PART.test(name) || MODERN_PART.test(name);
}

function authors(parts: ReadonlyMap<string, Buffer>, file: string, tag: string): Map<string, string> {
  return new Map(Array.from(openingTags(parts.get(file)?.toString('utf8') ?? '', tag),
    ([author]) => [attribute(author, 'id'), attribute(author, 'name')]));
}

function commentSlides(parts: ReadonlyMap<string, Buffer>, ordinals: ReturnType<typeof slideOrdinals>) {
  const slides = new Map<string, number>();
  for (const [part, bytes] of parts) {
    const number = SLIDE_RELS.exec(part)?.[1];
    if (!number) continue;
    const slide = ordinals ? ordinals.paths.get(`ppt/slides/slide${number}.xml`) : Number(number);
    if (slide === undefined) continue;
    for (const [relationship] of bytes.toString('utf8').matchAll(RELATIONSHIP)) {
      const type = attribute(relationship, 'Type');
      if (!/\/(comments|modernComment)$/.test(type)) continue;
      const target = relatedPart(relationship, '/ppt/slides');
      if (target) slides.set(target, slide);
      if (target && !parts.has(target)) throw new Error('A PowerPoint comment part is missing');
    }
  }
  return slides;
}

function modernComments(
  xml: string, authors: Map<string, string>, ids: Map<string, number> | undefined,
  owningSlide: number | undefined, textOf: XMLText,
): DeckComment[] {
  const comments: DeckComment[] = [];
  for (const [, tag, body] of completeElements(xml, 'cm')) {
    const moniker = openingTags(body, 'sldMk').next().value?.[0];
    const anchoredSlide = moniker ? ids?.get(attribute(moniker, 'sldId')) : undefined;
    const slide = anchoredSlide ?? owningSlide ?? 0;
    const entry = (tag: string, body: string) => ({
      slide, by: authors.get(attribute(tag, 'authorId')) ?? '', at: attribute(tag, 'created'),
      text: textOf(elements(body, 'txBody').next().value?.[2] ?? '', 'a:t', 'a:p', true).replace(/\n$/, ''),
    });
    const replies = elements(body, 'replyLst').next().value;
    const ownBody = replies ? body.replace(replies[0], '') : body;
    comments.push(entry(tag, ownBody));
    if (replies) {
      for (const [, reply, content] of completeElements(replies[2], 'reply')) comments.push(entry(reply, content));
    }
  }
  return comments;
}

/** Legacy comments are related to a slide part. Modern comments can carry an explicit slide anchor (#1784). */
export function commentsFromParts(parts: ReadonlyMap<string, Buffer>, textOf: XMLText): DeckComment[] {
  const ordinals = slideOrdinals(parts);
  const slides = commentSlides(parts, ordinals);
  const legacyAuthors = authors(parts, LEGACY_AUTHORS, 'cmAuthor');
  const modernAuthors = authors(parts, MODERN_AUTHORS, 'author');
  const comments: DeckComment[] = [];
  for (const [part, bytes] of parts) {
    const slide = slides.get(part);
    if (MODERN_PART.test(part)) {
      for (const comment of modernComments(bytes.toString('utf8'), modernAuthors, ordinals?.ids, slide, textOf)) {
        comments.push(comment);
      }
    } else if (slide !== undefined && LEGACY_PART.test(part)) {
      for (const [, tag, body] of completeElements(bytes.toString('utf8'), 'cm')) {
        const text = elements(body, 'text').next().value?.[2] ?? '';
        comments.push({
          slide, by: legacyAuthors.get(attribute(tag, 'authorId')) ?? '', at: attribute(tag, 'dt'), text: xmlText(text),
        });
      }
    }
  }
  return comments.sort((left, right) => left.slide - right.slide);
}
