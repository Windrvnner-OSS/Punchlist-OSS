import { MAX_NAME_UNITS, SPACE } from './qaLogOwnerBytes';

const MIN_OWNER_FILE_BYTES = 162;

/**
 * Read the name from an Office owner file ("~$<file>"), laid out as LibreOffice's lock file code has it:
 * byte 0 is the ANSI name length and the name follows. Word puts the UTF-16 length at byte 54 and the name at 56.
 * Excel and PowerPoint pad with spaces, so a length of 0x20 at byte 54 with data before it means the length is at
 * byte 55 and the name at 57. Return null when the bytes are not a layout we can read.
 */
export function officeOwnerName(bytes: Buffer): string | null {
  if (bytes.length < MIN_OWNER_FILE_BYTES) return null;
  const ansiLength = bytes[0] ?? 0;
  const padded = bytes[54] === SPACE && (bytes[52] !== 0 || bytes[53] !== 0);
  const lengthAt = padded ? 55 : 54;
  const units = bytes.readUInt16LE(lengthAt);
  if (!inUnitRange(ansiLength) || !inUnitRange(units)) return null;
  const nameAt = lengthAt + 2;
  if (bytes.length < nameAt + 2 * units) return null;
  return bytes.subarray(nameAt, nameAt + 2 * units).toString('utf16le');
}

function inUnitRange(units: number): boolean {
  return units >= 1 && units <= MAX_NAME_UNITS;
}

/**
 * Return the name as it is, or '' when it is blank or would not show safely: control or direction characters,
 * broken Unicode.
 */
export function safeName(name: string): string {
  const control = /[\x00-\x1F\x7F-\x9F\uFFFD\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
  const broken = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
  return !name.trim() || control.test(name) || broken.test(name) ? '' : name;
}

/**
 * Read the fields of LibreOffice's ".~lock.<file>#": display name, user name, host, date and profile URL, separated
 * by commas and ended by a semicolon. A backslash escapes a comma, a semicolon or a backslash.
 */
export function nativeLockFields(text: string): string[] {
  const fields: string[] = [''];
  for (let i = 0; i < text.length; i++) {
    const char = text[i] ?? '';
    if (char === '\\' && i + 1 < text.length) {
      i++;
      fields[fields.length - 1] += text[i];
    } else if (char === ',') {
      fields.push('');
    } else if (char === ';') {
      break;
    } else {
      fields[fields.length - 1] += char;
    }
  }
  return fields;
}

/** The display name, else the user name. */
export function nativeLockName(text: string): string {
  const [display, login] = nativeLockFields(text);
  return safeName(display || login || '');
}
