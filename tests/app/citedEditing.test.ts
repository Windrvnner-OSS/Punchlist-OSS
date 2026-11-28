// @vitest-environment node
import { expect, it } from 'vitest';
import { citedRoom } from '../../src/app/citedEditing';
import { TEXT_MAX } from '../../src/domain/importExport';

it('reuses the selected text’s space, including when the field already exceeds the limit', () => {
  const full = 'x'.repeat(TEXT_MAX);
  expect(citedRoom(full, '')).toBe(0);
  expect(citedRoom(full, 'xxx')).toBe(3);
  expect(citedRoom(full + 'xx', 'xxx')).toBe(1);
  expect(citedRoom(full + 'xx', 'x')).toBe(0);
});
