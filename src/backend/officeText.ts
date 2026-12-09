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
import { control } from '../control';
import { notePart, notesFromParts, type SpeakerNote, wordComments } from './officeMarginalia';
import { commentsFromParts, deckCommentPart, type DeckComment } from './deckComments';
import { xmlText, XML_PREFIX } from './officeXml';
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
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = endOfDirectory(b);
  if (end < 0) throw new Error('not a zip file');
  const count = b.readUInt16LE(end + 10); let at = b.readUInt32LE(end + 16); const out = new Map<string, Buffer>();
  let room = maxBytes;
  for (let n = 0; n < count; n++) {
    if (b.readUInt32LE(at) !== 0x02014b50) throw new Error('a damaged zip file');
    const method = b.readUInt16LE(at + 10), size = b.readUInt32LE(at + 20), nameLen = b.readUInt16LE(at + 28), extra = b.readUInt16LE(at + 30), comment = b.readUInt16LE(at + 32), local = b.readUInt32LE(at + 42);
    const name = b.toString('utf8', at + 46, at + 46 + nameLen); at += 46 + nameLen + extra + comment;
    if (!want(name)) continue;
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28); const raw = b.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error('a zip method this reader does not know');
    if (method === 0 && raw.length > room) throw new UnzipTooLarge(maxBytes);   // before it is copied
    const part = method === 0 ? Buffer.from(raw) : unpackWithin(raw, room, maxBytes);
    room -= part.length;
    if (room < 0) throw new UnzipTooLarge(maxBytes);
    out.set(name, part);
  }
  return out;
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

/**
 * The words of an XML part, paragraph by paragraph: the text of every `textTag` element, a new line at the end of each
 * `paraTag`, and nothing from deleted text (`w:delText` is a different element, so it is never read).
 */
function textOf(xml: string, textTag: string, paraTag: string, preserve = false): string {
  const out: string[] = [];
  const textName = preserve ? XML_PREFIX + textTag.split(':')[1] : textTag;
  const paraName = preserve ? XML_PREFIX + paraTag.split(':')[1] : paraTag;
  const breaks = preserve ? `<${XML_PREFIX}tab\\s*/>|<${XML_PREFIX}(?:br|cr)\\b[^>]*>` : '<w:tab/>|<w:br/>';
  const pattern = `<${textName}(?:\\s[^>]*)?>([^<]*)</${textName}>|</${paraName}>|${breaks}`;
  for (const [tag, value] of xml.matchAll(new RegExp(pattern, 'g'))) {
    if (value !== undefined) out.push(xmlText(value));
    else if (tag.startsWith('</')) out.push('\n');
    else if (preserve) out.push(/^<(?:[\w.-]+:)?tab\b/.test(tag) ? '\t' : '\n');
    else out.push(' ');
  }
  const text = out.join('');
  return preserve ? text : text.replace(/[ \t]+\n/g, '\n');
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
  } catch (cause) {
    throw new OfficeAnnotationReadError(message, { cause });
  }
}

export function officeNotes(bytes: Uint8Array): SpeakerNote[] {
  return readAnnotation('PowerPoint annotations could not be read', () =>
    notesFromParts(unzip(bytes, notePart), textOf));
}

export function deckComments(bytes: Uint8Array): DeckComment[] {
  return readAnnotation('PowerPoint annotations could not be read', () =>
    commentsFromParts(unzip(bytes, deckCommentPart), textOf));
}

/** Read the text of a .docx or .pptx file. Throws when the file cannot be read (damaged, or locked with a password, which makes it no zip). */
export function officeText(bytes: Uint8Array, name: string, requireCompleteWord = false): OfficeText {
  if (DIRECT_DECK.test(name)) {
    const slidePart = /^ppt\/slides\/slide(\d+)\.xml$/;
    const slides = [...unzip(bytes, (n) => slidePart.test(n))]
      .sort(([left], [right]) => Number(slidePart.exec(left)?.[1]) - Number(slidePart.exec(right)?.[1]))
      .map(([, part]) => textOf(part.toString('utf8'), 'a:t', 'a:p'));
    // Each read has the existing unzip limit, so notes do not take room away from the slide body (#1781).
    const notes = officeNotes(bytes);
    const comments = deckComments(bytes);
    const annotations = [...comments, ...notes].map((entry) => entry.text);
    return {
      units: [...slides, ...annotations],
      text: slides.join('\n'), first: slides[0] ?? '', tracked: 0,
      extra: annotations.join('\n'),
      comments: comments.length, notes: notes.length,
    };
  }
  const wanted = /^word\/(?:header\d*|footer\d*|footnotes|endnotes)\.xml$/;
  const parts = unzip(bytes, (n) => n === 'word/document.xml' || wanted.test(n));
  const doc = parts.get('word/document.xml');
  if (!doc) throw new Error('not a Word document');
  const xml = doc.toString('utf8');
  // A truncated Word body can otherwise look like a readable document with no matching text.
  if (requireCompleteWord && /<w:document[\s>]/.test(xml) && !/<\/w:document\s*>/.test(xml)) {
    throw new Error('a truncated Word document');
  }
  // text moved away keeps its words in w:t at the old place: as accepted, only the new place has them
  const words = (part: string) => textOf(part.replace(/<w:moveFrom\b[^>]*>[\s\S]*?<\/w:moveFrom>/g, ''), 'w:t', 'w:p');
  const text = words(xml);
  // every header, footer, footnote and endnote part follows the body, in the zip's order (the order does not change
  // what the index finds), a header the document does not use included; the title stays the body's start
  const others = [...parts].filter(([n]) => wanted.test(n)).map(([, x]) => words(x.toString('utf8')));
  // each tracked change is one element: an insertion, a deletion, a move (from and to), a change of format, or a table cell added or taken out. Counted so, Word's count matches LibreOffice's
  const tracked = (xml.match(/<w:(?:ins|del|moveFrom|moveTo|rPrChange|pPrChange|tblPrChange|trPrChange|tcPrChange|sectPrChange|cellIns|cellDel)[\s>]/g) ?? []).length;
  const commentsPart = 'word/comments.xml';
  const commentsXml = requireCompleteWord ? undefined : unzip(bytes, (name) => name === commentsPart).get(commentsPart);
  const comments = commentsXml
    ? readAnnotation('Word comments could not be read', () => wordComments(commentsXml.toString('utf8'), textOf))
    : [];
  return {
    units: [text, ...others, ...comments],
    text: [text, ...others].join('\n'), first: text, tracked,
    extra: comments.join('\n'), comments: comments.length, notes: 0,
  };
}
