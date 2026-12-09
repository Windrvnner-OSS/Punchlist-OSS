import { expect, it } from 'vitest';
import { decodeCellText, encodeCellText } from '../../src/domain/cellText';

it.each([
  ['a\rb\r\nc', 'a_x000D_b_x000D_\nc'],
  ['a\u000bb _x000D_ _X000d_', 'a_x000B_b _x005F_x000D_ _x005F_X000d_'],
  ['_x0041\u000b', '_x005F_x0041_x000B_'],
  ['_x005F_x000B_', '_x005F_x005F_x005F_x000B_'],
])('round-trips %j as SpreadsheetML text', (text, encoding) => {
  expect(encodeCellText(text)).toBe(encoding);
  expect(decodeCellText(encoding)).toBe(text);
});

it('recognizes both hex cases without decoding the result again', () => {
  expect(decodeCellText('_x000d__x000B__x005F_x000D_')).toBe('\r\u000b_x000D_');
});
