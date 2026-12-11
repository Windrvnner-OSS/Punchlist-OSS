import { expect, test } from 'vitest';
import { MODEL_TEXT_MAX } from '../../src/domain/importExport';
import { overlongText } from '../../src/backend/overlongText';
import { isUnitList, readUnits, renderUnits, unitProblems } from '../../src/backend/citationUnits';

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
  ['inline marker', [[{ sentence: 'Text[^1]', cites: [1] }]], 'text[0][0]'],
])('reports %s with its path', (_name, value, path) => {
  expect(readUnits(value).problems).toContainEqual(expect.stringContaining(path));
});

test('renders 2,048 units without splitting or changing their prose', () => {
  const sentences = ['Class C. The fee', 'C. Smith checked cl. 27.3', 'approx. 1.25x', '[^2]: <<'];
  const paragraphs = Array.from({ length: 512 }, () => sentences.map((sentence) => ({ sentence, cites: [1] })));
  const units = readUnits(JSON.parse(JSON.stringify(paragraphs))).units;
  expect(renderUnits(units)).toBe(Array(512).fill(
    'Class C. The fee [^1] C. Smith checked cl. 27.3 [^1] approx. 1.25x [^1] [^2]: << [^1]',
  ).join('\n\n'));
});

test('checks all cited sources in a unit and permits explicit absence', () => {
  const units = readUnits([[{ sentence, cites: [1, 2] }, { sentence, absent: true }]]).units;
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

test('renders readable text and numbers from malformed units and raw paragraphs', () => {
  const { units, problems } = readUnits([
    'Raw paragraph.',
    ['Raw member.', { sentence: 'Partly cited.', cites: [1, '2', 0] }, { sentence: 'Inline [^2]' }],
    [{ sentence: 'Both.', cites: [1], absent: true }, { sentence: '', cites: [2] }, { cites: [3] }],
  ]);
  expect(renderUnits(units)).toBe([
    'Raw paragraph.',
    'Raw member. Partly cited. [^1] Inline [^2]',
    'Both. [^1] [^absent] [^2] [^3]',
  ].join('\n\n'));
  expect(units[0][0].raw).toBe(true);
  expect(units[1][0].raw).toBe(true);
  expect(problems).toHaveLength(9);
});

test.each(['body', 'paragraphs'])('counts rendered citations toward the cell limit for %s', (field) => {
  const sentence = 'x'.repeat(MODEL_TEXT_MAX);
  expect(overlongText(JSON.stringify({ [field]: [[{ sentence }]] }))).toBe(false);
  expect(overlongText(JSON.stringify({ [field]: [[{ sentence, cites: [1] }]] }))).toBe(true);
});

test('accepts a flat list of units, reports it, and loses no sentence', () => {
  const flat = [{ sentence: 'First.', cites: [1] }, { sentence: 'Second.' }];
  expect(isUnitList('text', flat)).toBe(true);
  expect(isUnitList('notes', flat)).toBe(false);
  expect(renderUnits(readUnits(flat).units)).toBe('First. [^1]\n\nSecond.');
  expect(readUnits(flat).problems).toContainEqual(expect.stringContaining('text[0] needs at least one unit'));
});
