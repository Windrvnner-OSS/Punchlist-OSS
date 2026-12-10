import { appendAll } from '../domain/appendAll';
import { annotationText } from './officeBody';
import { DRAWING, MODERN_COMMENT, PRESENTATION, SLIDE_MONIKER, type Namespace } from './ooxmlNames';
import type { SlideLink } from './officeMarginalia';
import { slideOrdinals } from './ooxmlPackage';
import { namedXml, readSmallXml, xmlAttribute, xmlChild, xmlChildren, xmlDescendants } from './xmlStream';
import type { XmlNode } from './xmlStream';

export interface DeckComment { slide: number; by: string; at: string; text: string }

const LEGACY_AUTHORS = 'ppt/commentAuthors.xml';
const MODERN_AUTHORS = 'ppt/authors.xml';
const MODERN_PART = /^ppt\/comments\/modernComment[^/]*\.xml$/;

export function deckCommentPart(name: string): boolean {
  return name === LEGACY_AUTHORS || name === MODERN_AUTHORS || MODERN_PART.test(name);
}

const attr = (node: XmlNode, field: string) => xmlAttribute(node.tag, '', field) ?? '';

function authors(
  parts: ReadonlyMap<string, Buffer>, file: string, namespace: Namespace | string, tag: string,
): Map<string, string> {
  const xml = parts.get(file)?.toString('utf8');
  return new Map(xml === undefined ? [] : xmlChildren(readSmallXml(xml), namespace, tag)
    .map((node) => [attr(node, 'id'), attr(node, 'name')]));
}

function modernComments(
  root: XmlNode, authors: Map<string, string>, ids: Map<string, number> | undefined, owningSlide: number | undefined,
): DeckComment[] {
  const comments: DeckComment[] = [];
  for (const node of xmlChildren(root, MODERN_COMMENT, 'cm')) {
    const moniker = xmlDescendants(node, SLIDE_MONIKER, 'sldMk').next().value;
    const slide = (moniker && ids?.get(attr(moniker, 'sldId'))) ?? owningSlide ?? 0;
    const entry = (comment: XmlNode) => ({
      slide, by: authors.get(attr(comment, 'authorId')) ?? '', at: attr(comment, 'created'),
      text: annotationText(xmlChild(comment, MODERN_COMMENT, 'txBody'), DRAWING),
    });
    comments.push(entry(node));
    const replies = xmlChild(node, MODERN_COMMENT, 'replyLst');
    for (const reply of xmlChildren(replies, MODERN_COMMENT, 'reply')) comments.push(entry(reply));
  }
  return comments;
}

function commentSlides(parts: ReadonlyMap<string, Buffer>, links: SlideLink[]): Map<string, number> {
  const slides = new Map<string, number>();
  for (const { type, target, slide } of links) {
    if (type !== 'comments' && type !== 'modernComment') continue;
    if (!parts.has(target)) throw new Error(`A PowerPoint comment part is missing: ${target}`);
    slides.set(target, slide);
  }
  return slides;
}

function legacyComments(root: XmlNode, authors: Map<string, string>, slide: number): DeckComment[] {
  return xmlChildren(root, PRESENTATION, 'cm').map((node) => ({
    slide,
    by: authors.get(attr(node, 'authorId')) ?? '',
    at: attr(node, 'dt'),
    text: xmlChild(node, PRESENTATION, 'text')?.text ?? '',
  }));
}

/** Legacy comments are related to a slide part. Modern comments can carry a slide anchor (#1784). */
export function commentsFromParts(parts: ReadonlyMap<string, Buffer>, links: SlideLink[]): DeckComment[] {
  const ordinals = slideOrdinals(parts);
  const slides = commentSlides(parts, links);
  const legacy = authors(parts, LEGACY_AUTHORS, PRESENTATION, 'cmAuthor');
  const modern = authors(parts, MODERN_AUTHORS, MODERN_COMMENT, 'author');
  const comments: DeckComment[] = [];
  for (const [part, bytes] of parts) {
    const slide = slides.get(part);
    if (slide === undefined && !MODERN_PART.test(part)) continue;
    const root = readSmallXml(bytes.toString('utf8'));
    if (namedXml(root, MODERN_COMMENT, 'cmLst')) {
      appendAll(comments, modernComments(root, modern, ordinals?.ids, slide));
    } else if (slide !== undefined && namedXml(root, PRESENTATION, 'cmLst')) {
      appendAll(comments, legacyComments(root, legacy, slide));
    } else {
      throw new Error(`Unknown PowerPoint comments root in ${part}`);
    }
  }
  return comments.sort((left, right) => left.slide - right.slide);
}
