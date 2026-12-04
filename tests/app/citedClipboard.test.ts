// @vitest-environment node
import { expect, it } from 'vitest';
import { clipForFinding, readClip } from '../../src/app/citedClipboard';
import type { Source } from '../../src/domain/model';

it.each(['', '{', 'null', '{}', '{"sources":[]}', '{"text":"Only text"}',
  '{"text":"x","sources":[null]}', '{"text":"x","sources":[{"docId":"one"}]}',
  '{"text":"x","sources":[{"docId":1,"loc":"p. 2"}]}',
  "[]", "\"text\"", '{"text":"x","sources":[{"docId":"one","loc":null}]}',
  '{"text":"x","sources":[{"docId":"one","loc":"p. 1"},false]}',
])('rejects a malformed or incomplete clipboard passage %j', (raw) => {
  expect(readClip(raw)).toBeNull();
});

it('accepts an empty passage and identifies a source by its document ID and location alone', () => {
  expect(readClip('{"text":"","sources":[]}')).toEqual({ text: '', sources: [] });
  const clip = { text: '  See [1]. ', sources: [{ docId: 'one', loc: '' }] };
  expect(readClip(JSON.stringify(clip))).toEqual(clip);
});

it('renumbers by the first exact document ID and location and preserves literal brackets', () => {
  const one: Source = { docId: 'one', loc: 'p. 1', doc: 'Copy.pdf' };
  const two = { ...one, docId: 'two' };
  const destinations = [two, { ...one, loc: 'p. 2' }, { ...one, doc: 'Renamed.pdf' }, one];
  const clip = { text: 'A [1] B [2] [0] [5].', sources: [one, two] };
  expect(clipForFinding(clip, destinations)).toBe('A [3] B [1] [0] [5].');
});

it('removes an unavailable marker and only the horizontal whitespace immediately before it', () => {
  const source = { docId: 'one', loc: 'p. 1', doc: 'Report.pdf' };
  const clip = { text: 'A  \t[1]\nB\n\t [1]  C [99]', sources: [source] };
  expect(clipForFinding(clip, [{ ...source, loc: 'p. 2' }])).toBe('A\nB\n  C [99]');
  expect(clipForFinding(clip, [])).toBe('A\nB\n  C [99]');
});

it('omits absence markers when pasting a cited passage', () => {
  const source = { docId: 'one', loc: 'p. 1', doc: 'Report.pdf' };
  const clip = { text: 'Date unknown. [absent] Rate agreed. [1]', sources: [source] };
  expect(clipForFinding(clip, [source])).toBe('Date unknown. Rate agreed. [1]');
});
