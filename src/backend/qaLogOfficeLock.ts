import fs from 'node:fs';
import path from 'node:path';
import { expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';

/**
 * Return null if there is no lock, or an empty name if the lock cannot identify who opened the log.
 * Excel's "~$<file>" repeats the length and name in UTF-16 at byte 54, so mismatched lengths do not name anyone.
 * LibreOffice's ".~lock.<file>#" starts with comma-separated display and user names. A backslash escapes a comma.
 * Only read the start of either file.
 */
export function whoHasOpen(folder: string, file: string): string | null {
  const excel = path.join(folder, `~$${file}`);
  const office = path.join(folder, `.~lock.${file}#`);
  const read = (f: string) => {
    let fd: number | undefined;
    try {
      fd = fs.openSync(f, 'r');
      const bytes = Buffer.alloc(1024);
      return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, 0));
    } catch (e) {
      if (isKind(e, 'ENOENT')) {
        expected(e, 'ENOENT');
        return null;
      }
      noted(e, 'reading a lock file');
      return Buffer.alloc(0); // a lock file we may not read still says it is open
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  const x = read(excel);
  if (x) {
    const n = x.length > 55 ? x.readUInt16LE(54) : 0;
    if (n <= 0 || n > 54 || x[0] !== n || x.length < 56 + 2 * n) return '';
    return clean(x.subarray(56, 56 + 2 * n).toString('utf16le'));
  }
  const o = read(office);
  if (o) {
    const f = (o.toString('utf8').split(/[;\n]/)[0] ?? '').split(/(?<!\\),/).map((v) => v.replace(/\\(.)/g, '$1'));
    return clean(f[0] ?? '') || clean(f[1] ?? '');
  }
  return null;
}
/** A name needs a letter and cannot carry control characters, direction marks or broken Unicode. */
function clean(name: string): string {
  const text = name.replace(/\0/g, '').trim();
  const control = /[\x00-\x1F\x7F-\x9F\uFFFD\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
  const broken = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
  return /\p{L}/u.test(text) && !control.test(text) && !broken.test(text) ? text.slice(0, 80) : '';
}
