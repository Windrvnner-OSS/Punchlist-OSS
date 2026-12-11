import { expect, test } from 'vitest';
import { overlongText } from '../../src/backend/overlongText';
import { readCitationUnits, renderUnits, unitProblems } from '../../src/backend/citationUnits';
import { resultValue } from '../../src/domain/result';

const sentence = 'Text.';
test.each([
  ['not paragraphs', 'Text.', 'text'],
  ['empty paragraph', [[]], 'text[0]'],
  ['no choice', [[{ sentence }]], 'text[0][0]'],
  ['both choices', [[{ sentence, cites: [1], absent: true }]], 'text[0][0]'],
  ['empty cites', [[{ sentence, cites: [] }]], 'text[0][0]'],
  ['false absence', [[{ sentence, absent: false }]], 'text[0][0]'],
  ['blank sentence', [[{ sentence: ' ', absent: true }]], 'text[0][0]'],
  ['zero reference', [[{ sentence, cites: [0] }]], 'text[0][0]'],
  ['fractional reference', [[{ sentence, cites: [1.5] }]], 'text[0][0]'],
  ['missing reference', [[{ sentence, cites: [2] }]], 'text[0][0]'],
  ['inline marker', [[{ sentence: 'Text[^1]', cites: [1] }]], 'text[0][0]'],
])('rejects %s with its path', (_name, value, path) => {
  expect(readCitationUnits(value, 1)).toMatchObject({ ok: false, error: { message: expect.stringContaining(path) } });
});

test('renders 2,048 units without splitting or changing their prose', () => {
  const sentences = ['Class C. The fee', 'C. Smith checked cl. 27.3', 'approx. 1.25x', '[^2]: <<'];
  const paragraphs = Array.from({ length: 512 }, () => sentences.map((sentence) => ({ sentence, cites: [1] })));
  const units = resultValue(readCitationUnits(JSON.parse(JSON.stringify(paragraphs)), 1));
  expect(renderUnits(units)).toBe(Array(512).fill(
    'Class C. The fee [^1] C. Smith checked cl. 27.3 [^1] approx. 1.25x [^1] [^2]: << [^1]',
  ).join('\n\n'));
});

test('checks all cited sources in a unit and permits explicit absence', () => {
  const units = resultValue(readCitationUnits([[{ sentence, cites: [1, 2] }, { sentence, absent: true }]], 2));
  const sources = [{ doc: '', docId: 'a', loc: '' }, { doc: 'b', docId: 'b', loc: 'p. 1' }];
  expect(unitProblems(units, sources)).toEqual([
    expect.stringContaining('source 1 needs a document and a page or cell, source 2 needs a quote'),
  ]);
  expect(renderUnits(units)).toBe('Text. [^1] [^2] Text. [^absent]');
});

test('checks the whole text budget across units in one report finding', () => {
  const sentence = 'The agreement records the terms. '.repeat(475);
  const body = [[{ sentence, absent: true }, { sentence, absent: true }]];
  expect(overlongText(JSON.stringify({ issues: [{ title: 'Terms', body, sources: [] }] }))).toBe(true);
});
