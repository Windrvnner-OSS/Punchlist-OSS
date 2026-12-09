/**
 * A conversion kept by the bytes it was made from (#1739). LibreOffice converting a workbook is the cost of every
 * read of it, and a paged read (a preview a page at a time, a sheet a rectangle at a time) reads the same file once a
 * page, so the same bytes are converted once. Reads that overlap share the one conversion, a failed conversion is not
 * kept, and only the last few are held so a long session does not keep every workbook it read.
 */
import { createHash } from 'node:crypto';
import { noted } from '../ports/errorNotes';

export function convertedOnce<T>(kept: number) {
  const converted = new Map<string, Promise<T>>();
  return (bytes: Uint8Array, kind: string, convert: () => Promise<T>): Promise<T> => {
    const key = `${kind}:${createHash('sha256').update(bytes).digest('hex')}`;
    const hit = converted.get(key);
    if (hit) return hit;
    const converting = convert();
    converted.set(key, converting);
    converting.catch((error) => {
      converted.delete(key);
      noted(error, 'a conversion that failed');
    });
    if (converted.size > kept) converted.delete(converted.keys().next().value as string);
    return converting;
  };
}
