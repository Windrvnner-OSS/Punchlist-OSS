const EXCEL_OWNER_FILE_BYTES = 165;
export const MAX_NAME_UNITS = 52;
export const SPACE = 0x20;
/** Excel pads the ANSI name with spaces up to and including this index, then writes the UTF-16 length. */
const LAST_FILL_INDEX = MAX_NAME_UNITS + 2;
const UTF16_LENGTH_AT = LAST_FILL_INDEX + 1;
const UTF16_NAME_AT = UTF16_LENGTH_AT + 2;

/** `name` cut to at most 52 UTF-16 units, never between the two halves of a surrogate pair. */
function cutName(name: string): string {
  if (name.length <= MAX_NAME_UNITS) return name;
  const lastKept = name.charCodeAt(MAX_NAME_UNITS - 1);
  const splitsPair = lastKept >= 0xd800 && lastKept <= 0xdbff;
  return name.slice(0, splitsPair ? MAX_NAME_UNITS - 1 : MAX_NAME_UNITS);
}

/**
 * The bytes of an Excel owner file ("~$<file>") for `user`, as LibreOffice's writer lays them out
 * (svl/source/misc/msodocumentlockfile.cxx, WriteEntryToStream, Excel case): the name length, the ANSI name,
 * space fill, the UTF-16 length, the UTF-16 name, then alternating space and zero bytes to 165 bytes.
 */
export function excelOwnerBytes(user: string): Buffer {
  const name = cutName(user);
  const bytes = Buffer.alloc(EXCEL_OWNER_FILE_BYTES);
  bytes[0] = name.length;
  for (let index = 1; index <= LAST_FILL_INDEX; index++) {
    const unit = index <= name.length ? name.charCodeAt(index - 1) & 0xff : SPACE;
    bytes[index] = unit;
  }
  bytes.writeUInt16LE(name.length, UTF16_LENGTH_AT);
  bytes.write(name, UTF16_NAME_AT, 'utf16le');
  for (let index = UTF16_NAME_AT + 2 * name.length; index < bytes.length; index++) {
    bytes[index] = (index - UTF16_NAME_AT) % 2 === 0 ? SPACE : 0;
  }
  return bytes;
}

export interface NativeOwner {
  user: string;
  host: string;
  at: Date;
  profileUrl: string;
}

const escapeField = (field: string): string => field.replace(/[\\,;]/g, (character) => `\\${character}`);
const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** LibreOffice's date format for the lock file: dd.MM.yyyy HH:mm, in local time. */
function lockDate(at: Date): string {
  const day = `${twoDigits(at.getDate())}.${twoDigits(at.getMonth() + 1)}.${at.getFullYear()}`;
  return `${day} ${twoDigits(at.getHours())}:${twoDigits(at.getMinutes())}`;
}

/**
 * The bytes of LibreOffice's ".~lock.<file>#": display name (empty, the OS user name is the user field), user,
 * host, date and profile URL, separated by commas and ended by a semicolon.
 */
export function nativeOwnerBytes(owner: NativeOwner): Buffer {
  const fields = ['', owner.user, owner.host, lockDate(owner.at), owner.profileUrl];
  return Buffer.from(`${fields.map(escapeField).join(',')};`, 'utf8');
}
