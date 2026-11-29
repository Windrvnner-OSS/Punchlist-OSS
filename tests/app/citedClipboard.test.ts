// @vitest-environment node
import { expect, it } from 'vitest';
import { readClip } from '../../src/app/citedClipboard';

it.each(['', '{', 'null', '{}', '{"sources":[]}', '{"text":"Only text"}',
  '{"text":"x","sources":[null]}', '{"text":"x","sources":[{"docId":"one"}]}',
  '{"text":"x","sources":[{"docId":1,"loc":"p. 2"}]}',
])('rejects a malformed or incomplete clipboard passage %j', (raw) => {
  expect(readClip(raw)).toBeNull();
});

it('accepts an empty passage and identifies a source by its document ID and location alone', () => {
  expect(readClip('{"text":"","sources":[]}')).toEqual({ text: '', sources: [] });
  const clip = { text: '  See [1]. ', sources: [{ docId: 'one', loc: '' }] };
  expect(readClip(JSON.stringify(clip))).toEqual(clip);
});
