/**
 * Read text directly from a Word (.docx, .docm) or PowerPoint (.pptx, .pptm, .ppsx, .ppsm) file.
 * Such a file is a zip of XML parts: Word's text is in word/document.xml and its header, footer, footnote and endnote
 * parts, PowerPoint's in one part per slide. Indexing uses this text, and Word quote checks can use it too.
 * Quotes from .doc and .rtf use the converter's text when Word quotes are checked against the document.
 * The converter still makes the pages sent to the model service and returned by source reads.
 *
 * Word's tracked changes are read as accepted: inserted text counts, deleted text does not. Its pages show them as
 * markup, deleted words included, so a word found only in deleted text is shown on a page but is not in this index.
 */
import { linkedOfficeParts, relatedOfficeText } from './officeRelatedText';
import {
  CONTENT_TYPES_PART, partsOfContentType, PRESENTATION_PART, relationshipsPart, SLIDE_CONTENT_TYPE, slideOrdinals,
} from './ooxmlPackage';
import { readOfficeBody, slideBody, wordBody } from './officeBody';
import { chained } from '../domain/errors';
import { control } from '../control';
import { notesFromParts, slideLinks, type SpeakerNote, wordComments } from './officeMarginalia';
import { commentsFromParts, deckCommentPart, type DeckComment } from './deckComments';
import { UnzipTooLarge, endOfDirectory, inflateWithin, unzipLimitBytes } from './zipParts';

export const WORD_XML = /\.doc[xm]$/i;
export const WORD_OLD = /\.(doc|rtf)$/i;

/** Word quotes can be matched against the file itself or its converted page. */
export const usesWordQuoteText = (name: string): boolean =>
  (WORD_XML.test(name) || WORD_OLD.test(name)) && control.quotes.wordText === 'document';

/** the files whose text is read this way; older formats (.doc, .ppt, .rtf) are still converted at indexing */
export const DIRECT = /\.(doc[xm]|pp[ts][xm])$/i;
export const DIRECT_DECK = /\.pp[ts][xm]$/i;

/**
 * The parts of a zip file whose names pass `want`, by name. Throws on a file that is not a zip it can read, and
 * `UnzipTooLarge` when the parts together unpack to more than `maxBytes`.
 */
export function unzip(
  bytes: Uint8Array, want: (name: string) => boolean, maxBytes = unzipLimitBytes(),
): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  unzipInto(bytes, want, out, maxBytes);
  return out;
}

/** Add parts within the same total unpacking budget. */
export function unzipInto(
  bytes: Uint8Array, want: (name: string) => boolean, out: Map<string, Buffer>, maxBytes = unzipLimitBytes(),
): void {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = endOfDirectory(b);
  if (end < 0) throw new Error('not a zip file');
  const count = b.readUInt16LE(end + 10);
  let at = b.readUInt32LE(end + 16);
  let room = maxBytes;
  for (const part of out.values()) room -= part.length;
  for (let n = 0; n < count; n++) {
    if (b.readUInt32LE(at) !== 0x02014b50) throw new Error('a damaged zip file');
    const method = b.readUInt16LE(at + 10);
    const size = b.readUInt32LE(at + 20);
    const nameLength = b.readUInt16LE(at + 28);
    const extra = b.readUInt16LE(at + 30);
    const comment = b.readUInt16LE(at + 32);
    const local = b.readUInt32LE(at + 42);
    const name = b.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extra + comment;
    if (!want(name)) continue;
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(start, start + size);
    const part = unpackPart(method, raw, room, maxBytes);
    room -= part.length;
    if (room < 0) throw new UnzipTooLarge(maxBytes);
    out.set(name, part);
  }
}

function unpackPart(method: number, raw: Uint8Array, room: number, maxBytes: number): Buffer {
  if (method === 8) return unpackWithin(raw, room, maxBytes);
  if (method !== 0) throw new Error('a zip method this reader does not know');
  if (raw.length > room) throw new UnzipTooLarge(maxBytes); // before it is copied
  return Buffer.from(raw);
}

/** a deflated part's contents within the `room` left of the `maxBytes` all the parts may take */
function unpackWithin(raw: Uint8Array, room: number, maxBytes: number): Buffer {
  try {
    return inflateWithin(raw, room);
  } catch (error) {
    if (error instanceof UnzipTooLarge) throw new UnzipTooLarge(maxBytes, { cause: error });
    throw error;
  }
}

interface OfficeText {
  text: string;
  units: readonly string[];
  first: string;
  tracked: number;
  extra: string;
  comments: number;
  notes: number;
}

export class OfficeAnnotationReadError extends Error {}

function readAnnotation<T>(message: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new OfficeAnnotationReadError(message, { cause: chained('Reading annotation parts', error) });
  }
}

const SLIDE = /^ppt\/slides\/slide(\d+)\.xml$/;

/**
 * Listed slides follow the presentation, then every other slide part: one the content types declare at any path, or
 * a standard `slideN.xml` name, in part-number order (#426).
 */
function deckMetadata(bytes: Uint8Array) {
  const presentationRels = relationshipsPart(PRESENTATION_PART);
  const slideParts = new Map<string, number>();
  const names: string[] = [];
  // Annotation reads need to count even slides without annotations, but do not inflate their bodies.
  const parts = unzip(bytes, (name) => {
    names.push(name);
    const number = SLIDE.exec(name)?.[1];
    if (number) slideParts.set(name, Number(number));
    return name === PRESENTATION_PART || name === presentationRels || name === CONTENT_TYPES_PART;
  });
  const listed = slideOrdinals(parts)?.paths ?? new Map<string, number>();
  const declared = partsOfContentType(parts.get(CONTENT_TYPES_PART)?.toString('utf8'), names, SLIDE_CONTENT_TYPE);
  for (const name of declared) if (!slideParts.has(name)) slideParts.set(name, Number.POSITIVE_INFINITY);
  const unlisted = [...slideParts].filter(([name]) => !listed.has(name))
    .sort((left, right) => left[1] - right[1] || (left[0] < right[0] ? -1 : 1)).map(([name]) => name);
  const owners = [...listed.keys(), ...unlisted];
  const linked = new Set(owners.map(relationshipsPart));
  unzipInto(bytes, (name) => linked.has(name) && !parts.has(name), parts);
  return { parts, owners };
}

function deckAnnotationParts(bytes: Uint8Array, types: string[], extra?: (name: string) => boolean) {
  const { parts, owners } = deckMetadata(bytes);
  const links = [...slideLinks(parts, owners)].filter(({ type }) => types.includes(type));
  const targets = new Set(links.map(({ target }) => target));
  unzipInto(bytes, (name) => !parts.has(name) && (targets.has(name) || !!extra?.(name)), parts);
  return { parts, links };
}

export function officeNotes(bytes: Uint8Array): SpeakerNote[] {
  return readAnnotation('PowerPoint annotations could not be read', () => {
    const { parts, links } = deckAnnotationParts(bytes, ['notesSlide']);
    return notesFromParts(parts, links);
  });
}

export function deckComments(bytes: Uint8Array): DeckComment[] {
  return readAnnotation('PowerPoint annotations could not be read', () => {
    const { parts, links } = deckAnnotationParts(bytes, ['comments', 'modernComment'], deckCommentPart);
    return commentsFromParts(parts, links);
  });
}

/** Read exact relationship targets within the original body read's total unpacking limit (#430). */
function linkedText(bytes: Uint8Array, parts: Map<string, Buffer>, owners: string[]) {
  const links = new Map(owners.map((owner) => [owner, linkedOfficeParts(parts, owner)]));
  const targets = new Set([...links.values()].flatMap((entries) => entries.map(({ target }) => target)));
  if (targets.size) unzipInto(bytes, (name) => targets.has(name) && !parts.has(name), parts);
  return (owner: string) => relatedOfficeText(parts, links.get(owner) ?? []);
}

function deckBody(bytes: Uint8Array, { parts, owners }: ReturnType<typeof deckMetadata>): string[] {
  const targets = new Set(owners);
  unzipInto(bytes, (name) => targets.has(name) && !parts.has(name), parts);
  const missing = owners.find((name) => !parts.has(name));
  if (missing) throw new Error(`A presentation slide is missing: ${missing}`);
  if (!owners.length && !parts.has(PRESENTATION_PART)) throw new Error('not a PowerPoint presentation');
  const related = linkedText(bytes, parts, owners);
  return owners.map((name) => readOfficeBody(parts.get(name)!.toString('utf8'), name, slideBody).text + related(name));
}

/** Read the text of a .docx or .pptx file. Throws when the file cannot be read (damaged, or locked with a password, which makes it no zip). */
export function officeText(bytes: Uint8Array, name: string, requireCompleteWord = false): OfficeText {
  if (DIRECT_DECK.test(name)) {
    const metadata = deckMetadata(bytes);
    // Each read has the existing unzip limit, so notes do not take room away from the slide body (#1781).
    const notes = officeNotes(bytes);
    const comments = deckComments(bytes);
    const slides = deckBody(bytes, metadata);
    const annotations = [...comments, ...notes].map((entry) => entry.text);
    return {
      units: [...slides, ...annotations],
      text: slides.join('\n'), first: slides[0] ?? '', tracked: 0,
      extra: annotations.join('\n'),
      comments: comments.length, notes: notes.length,
    };
  }
  const wanted = /^word\/(?:header\d*|footer\d*|footnotes|endnotes)\.xml$/;
  const bodyPart = 'word/document.xml';
  const parts = unzip(bytes, (name) => name === bodyPart || wanted.test(name)
    || name === relationshipsPart(bodyPart));
  const doc = parts.get('word/document.xml');
  if (!doc) throw new Error('not a Word document');
  const body = readOfficeBody(doc.toString('utf8'), bodyPart, wordBody);
  const { tracked } = body;
  const text = body.text + linkedText(bytes, parts, [bodyPart])(bodyPart);
  // All marginal parts count, including the ones the document does not use (#1025).
  const others = [...parts].filter(([name]) => wanted.test(name))
    .map(([name, part]) => readOfficeBody(part.toString('utf8'), name, wordBody).text);
  const commentsPart = 'word/comments.xml';
  const commentsXml = requireCompleteWord ? undefined : unzip(bytes, (name) => name === commentsPart).get(commentsPart);
  const comments = commentsXml
    ? readAnnotation('Word comments could not be read', () => wordComments(commentsXml.toString('utf8')))
    : [];
  return {
    units: [text, ...others, ...comments],
    text: [text, ...others].join('\n'), first: body.text, tracked,
    extra: comments.join('\n'), comments: comments.length, notes: 0,
  };
}
