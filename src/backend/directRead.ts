import fs from 'node:fs';
import { OfficeAnnotationReadError, officeText } from './officeText';
import { UnzipTooLarge } from './zipParts';
import { mostUsed } from './words';
import { countWords, type WordIndex } from './wordIndex';
import { noted } from '../ports/errorNotes';

/** the parts of a file read that reading a Word or PowerPoint file straight from the file fills in */
export interface DirectRead {
  tracked?: number;
  comments?: number;
  notes?: number;
  pages?: number;
  words?: string[];
  textUnread: boolean;
}

/**
 * A Word or PowerPoint file's words, read straight from the file into `fileRead`; false when it cannot be read so
 * and goes to the converter. A file over limits.unzippedMB is named as unread and read again next run, never handed
 * to the converter and never saved as having no text.
 */
export function readDirect(
  index: Pick<WordIndex, 'add'> | undefined, dealId: string, docId: string, name: string, src: string, fileRead: DirectRead,
  onText?: (units: readonly string[]) => void,
): boolean {
  try {
    const text = officeText(fs.readFileSync(src), name);
    const searchable = text.extra ? `${text.text}\n${text.extra}` : text.text;
    // One count serves the index and the most used words (#2275).
    const counted = countWords(searchable, text.first);
    fileRead.words = mostUsed(counted.counts);
    // Counts from the package remain available even when an older record already has PDF pages (#1780, #1781).
    if (text.comments) fileRead.comments = text.comments;
    if (text.notes) fileRead.notes = text.notes;
    if (text.tracked && fileRead.pages === undefined) fileRead.tracked = text.tracked;
    index?.add(dealId, docId, counted);
    onText?.(text.units);
    return true;
  } catch (error) {
    noted(error, 'reading the text of an Office file');
    // The PDF fallback cannot recover Office annotations (#1780, #1784, #1786).
    if (!(error instanceof UnzipTooLarge || error instanceof OfficeAnnotationReadError)) return false;
    fileRead.words = undefined;
    fileRead.textUnread = true;
    return true;
  }
}
