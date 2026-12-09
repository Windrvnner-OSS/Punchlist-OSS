import { expect, it } from 'vitest';
import * as citations from '../../src/domain/cite';

const corpus = ['[2]', '[2019]', '$[250]', '[^1]: definition', '[^1^]', '[^01]', '[^99999999999999999999]'];

it('round-trips original spelling and whitespace across 2,000 answers', () => {
  for (let index = 0; index < 2_000; index++) {
    const answer = `  ${corpus[index % corpus.length]}  [^${index + 1}]\n [^absent]  `;
    expect(citations.renderCited(citations.parseCited(answer))).toBe(answer);
  }
});

it('strips only recognized markers and their preceding whitespace', () => {
  expect(citations.plainText('[2] [2019] $[250]  [^2] [^1]: definition [^1^] \n[^absent]'))
    .toBe('[2] [2019] $[250] [^1]: definition [^1^]');
});

it('leaves quoted response markers before the draft prefix', () => {
  expect(citations.plainText('Old [^1]\n\n New [^2]', { draftPrefix: 7 })).toBe('Old [^1]\n\n New');
});

it('reports out-of-range citations without counting prose or footnote definitions', () => {
  expect(citations.invalidMarkers('[^3] [^0] [^2] [^4]: definition [2019]', 2)).toEqual([3, 0]);
});

it.each(['[2]', '[^1^]', '[^1]: definition'])('rejects %s as the only citation', (marker) => {
  expect(citations.sentenceProblems(`The amount is stated. ${marker}`, [
    { doc: 'Agreement', docId: 'agreement', loc: 'p. 1', quote: 'The amount is stated.' },
  ])).not.toEqual([]);
});

it('displays a dangling marker literally', () => {
  expect(citations.splitCited('The amount is $[250]. [^2] Left over. [^3]', 2))
    .toEqual([{ text: 'The amount is $[250].', refs: [2] }, { text: ' Left over. [^3]', refs: [] }]);
});

it('strips absence but not numeric prose from an AI finding without sources', () => {
  expect(citations.findingText({ origin: 'ai', sources: [] }, 'Unknown [^5]. [^absent]')).toBe('Unknown [^5].');
});

it('strips absence but not numeric prose from an AI response without sources', () => {
  expect(citations.responseTextFor('Unknown [^5]. [^absent]', { origin: 'ai', sources: [] })).toBe('Unknown [^5].');
});

it.each([
  ['[^5]', '[^5] [^5]', '[^5]'],
  ['[^5]', '[^05]', '[^05]'],
])('rejects a newly introduced invalid occurrence from %s to %s', (before, after, invalid) => {
  expect(citations.newInvalidMarker(before, after, 1)).toBe(invalid);
});
