import { describe, expect, it } from 'vitest';
import { excelOwnerBytes, nativeOwnerBytes } from '../../src/backend/qaLogOwnerBytes';
import { nativeLockFields, nativeLockName, officeOwnerName } from '../../src/backend/qaLogOwnerFile';

describe('excelOwnerBytes', () => {
  it('writes 165 bytes whose name reads back', () => {
    const bytes = excelOwnerBytes('jdoe');
    expect(bytes.length).toBe(165);
    expect(bytes[0]).toBe(4);
    expect(officeOwnerName(bytes)).toBe('jdoe');
  });

  it('keeps a 52-unit name and cuts a 53-unit name to 52', () => {
    expect(officeOwnerName(excelOwnerBytes('a'.repeat(52)))).toBe('a'.repeat(52));
    expect(officeOwnerName(excelOwnerBytes('b'.repeat(53)))).toBe('b'.repeat(52));
  });

  it('never splits a surrogate pair when cutting', () => {
    const name = `${'c'.repeat(51)}\u{1F600}`;
    const bytes = excelOwnerBytes(name);
    expect(bytes[0]).toBe(51);
    expect(officeOwnerName(bytes)).toBe('c'.repeat(51));
  });

  it('pads the end with alternating space and zero bytes', () => {
    const bytes = excelOwnerBytes('a'.repeat(52));
    expect([...bytes.subarray(161)]).toEqual([0x20, 0, 0x20, 0]);
  });
});

describe('nativeOwnerBytes', () => {
  const at = new Date(2026, 0, 5, 9, 7);

  it('reads back the user name when the display name is empty', () => {
    const bytes = nativeOwnerBytes({ user: 'jdoe', host: 'pc1', at, profileUrl: 'file:///home/jdoe/.config' });
    const text = bytes.toString('utf8');
    expect(text).toBe(',jdoe,pc1,05.01.2026 09:07,file:///home/jdoe/.config;');
    expect(nativeLockName(text)).toBe('jdoe');
  });

  it('escapes commas, semicolons and backslashes', () => {
    const bytes = nativeOwnerBytes({ user: 'a,b;c\\d', host: 'h', at, profileUrl: 'p' });
    expect(nativeLockFields(bytes.toString('utf8'))[1]).toBe('a,b;c\\d');
  });
});
