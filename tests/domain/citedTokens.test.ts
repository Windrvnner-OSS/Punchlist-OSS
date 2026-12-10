import { expect, it } from 'vitest';
import * as citations from '../../src/domain/cite';
import { CitedInput, CitedValue, cited, piecesFitSources } from '../../src/domain/citedValue';

const corpus = ['[2]', '[2019]', '$[250]', '[^1]: definition', '[^1^]', '[^01]', '[^99999999999999999999]'];

it('round-trips original spelling and whitespace across 2,000 answers', () => {
  for (let index = 0; index < 2_000; index++) {
    const answer = `  ${corpus[index % corpus.length]}  [^${index + 1}]\n [^absent]  `;
    expect(citations.renderCited(citations.parseCited(answer))).toBe(answer);
  }
});

it('strips only recognized markers and their preceding whitespace', () => {
  expect(citations.stripMarkers('[2] [2019] $[250]  [^2] [^1]: definition [^1^] \n[^absent]'))
    .toBe('[2] [2019] $[250] [^1]: definition [^1^]');
});

it('leaves quoted response markers before the draft prefix', () => {
  expect(citations.stripMarkers('Old [^1]\n\n New [^2]', { draftPrefix: 7 })).toBe('Old [^1]\n\n New');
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

it('round trips model spacing and repeated atoms exactly', () => {
  const text = 'A \t[^01] [^1]\r\n[^absent] tail  ';
  const value = citations.citedFromModel(text, 1);
  expect(value).toEqual([
    'A', { cite: 1, spelling: '01', before: ' \t' }, { cite: 1, before: ' ' },
    { absent: true, before: '\r\n' }, ' tail  ',
  ]);
  expect(citations.renderPieces(value)).toBe(text);
  expect(citations.plainCited(value)).toBe('A tail  ');
});

it('keeps nonreferences literal', () => {
  const text = '[^0] [^2] [^1]: [^99999999999999999999]';
  expect(citations.citedFromModel(text, 1)).toBe(text);
  expect(citations.citedFromModel('A [^0]  [^1]', 1)).toEqual(['A [^0]', { cite: 1, before: '  ' }]);
  expect(citations.citedFromModel('[^9007199254740992]', 2 ** 54)).toBe('[^9007199254740992]');
});

it('render equality is not piece equality', () => {
  const literal = 'A [^1]';
  const pieces = ['A', { cite: 1, before: ' ' }];
  expect(citations.renderPieces(pieces)).toBe(literal);
  expect(citations.sameCited(literal, pieces)).toBe(false);
  expect(citations.sameCited(pieces, [...pieces, { cite: 1 }])).toBe(false);
});

it('canonicalizes empty and adjacent pieces', () => {
  expect(citations.cited(['', 'A', 'B', ''])).toBe('AB');
  expect(citations.cited([])).toBe('');
  expect(citations.cited(['A', { before: '', spelling: '1', cite: 1 }])).toEqual(['A', { cite: 1 }]);
  expect(citations.sameCited([{ before: '\t', spelling: '01', cite: 1 }], [
    { cite: 1, spelling: '01', before: '\t' },
  ])).toBe(true);
  expect(citations.sameCited([{ cite: 1 }, { absent: true }], [{ absent: true }, { cite: 1 }])).toBe(false);
});

it('splits display parts without parsing literal brackets', () => {
  expect(citations.splitPieces('Literal [^1].')).toEqual([{ text: 'Literal [^1].', refs: [] }]);
  expect(citations.splitPieces(['Literal [^1]. Model.', { cite: 1 }, { cite: 1 }, ' Missing.', { absent: true }]))
    .toEqual([
      { text: 'Literal [^1]. ', refs: [] },
      { text: 'Model.', refs: [1] },
      { text: ' ', refs: [] },
      { text: 'Missing.', refs: [], absent: true },
    ]);
});

it('validates raw edits before canonicalizing them', () => {
  const raw = ['', 'A', { cite: 1, spelling: '1', before: '' }];
  expect(CitedInput.parse(raw)).toEqual(raw);
  expect(CitedValue.parse(raw)).toEqual(['A', { cite: 1 }]);
  expect(CitedValue.parse(['A', 'B'])).toBe('AB');
  expect(CitedInput.safeParse([{ cite: 1, spelling: '01\n' }]).success).toBe(false);
  expect(CitedInput.safeParse([{ absent: true, before: 'x' }]).success).toBe(false);
});

it('bounds only attached numeric references', () => {
  expect(piecesFitSources(['[^999]', { absent: true }], 0)).toBe(true);
  expect(piecesFitSources([{ cite: 2 }], 2)).toBe(true);
  expect(piecesFitSources([{ cite: 2 }], 1)).toBe(false);
});

it('gives a whitespace run before an atom to the atom, so one rendering has one form (#2062)', () => {
  expect(cited(['A ', { cite: 1 }, ' ', { cite: 2 }, ' B.'])).toEqual(
    ['A', { cite: 1, before: ' ' }, { cite: 2, before: ' ' }, ' B.']);
  expect(citations.sameCited(['A ', { cite: 1 }], ['A', { cite: 1, before: ' ' }])).toBe(true);
  expect(citations.splitPieces(cited(['A.', { cite: 1 }, ' ', { cite: 2 }, ' B.']))
    .flatMap((part) => part.refs)).toEqual([1, 2]);
});
