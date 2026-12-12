// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { Source } from '../../src/domain/model';
import {
  findQuote, keepsPlaces, keepsSourcePlaces, markerPieces,
  citedFromModel, splitPieces, stripMarkers,
} from '../../src/domain/cite';

const splitCited = (text: string, count: number) => splitPieces(citedFromModel(text, count));
const flat = (t: string, n = 3) => splitCited(t, n).map((p) => [p.text, p.refs]);
describe('citation markers', () => {
  it('a marker ends its text run and does not affect text after it', () => {
    expect(flat('The draft sets the lock-up at 1.25x. [^1] The signed term sheet has 1.30x. [^2]')).toEqual([
      ['The draft sets the lock-up at 1.25x.', [1]], [' The signed term sheet has 1.30x.', [2]],
    ]);
  });
  it('no part is ever empty, and the text reads the same with the markers removed', () => {
    for (const t of ['One. [^1] Two. [^2]', 'One [^1]. Two [^2].', 'No markers at all. None.',
      '[^1] Starts with a marker.', 'Ends with two. [^1][^2]', 'A; b. [^3] c', 'Trailing space. [^1]  ', '']) {
      const parts = splitCited(t, 3);
      expect(parts.every((p) => p.text.length > 0)).toBe(true);
      expect(parts.map((p) => p.text).join('').replace(/\s+/g, ' ').trim()).toBe(t.replace(/\s*\[\^\d+\]/g,
        '').replace(/\s+/g, ' ').trim());
    }
  });
  it('groups the entire text run with its following citation regardless of punctuation', () => {
    expect(flat('Background first. More background. The point that matters. [^2] Afterthought.')).toEqual([
      ['Background first. More background. The point that matters.', [2]], [' Afterthought.', []],
    ]);
  });
  it('consecutive markers share a run and punctuation after a marker starts the next run', () => {
    expect(flat('Both documents agree. [^1][^2]')).toEqual([['Both documents agree.', [1, 2]]]);
    expect(flat('Both documents agree. [^1] [^2] Next.')).toEqual([['Both documents agree.', [1, 2]], [' Next.', []]]);
    expect(flat('The draft sets 1.25x [^1]. The term sheet has 1.30x [^2].')).toEqual([['The draft sets 1.25x', [1]],
      ['. The term sheet has 1.30x', [2]], ['.', []]]);
  });
  it('a marker with nothing before it cites nothing rather than the next sentence', () => {
    expect(flat('[^1] Starts with a marker.')).toEqual([[' Starts with a marker.', []]]);
  });

  describe('numbers in brackets that are not citations', () => {
    it('text with no sources is never touched', () => {
      const t = 'See clause [4] of the SFA and Schedule [12]; the amount is [100] m.';
      expect(flat(t, 0)).toEqual([[t, []]]);
    });
    it('only a number that names a source is a marker; everything else stays as written', () => {
      const t = 'The [2019] base case sets the test for the lock-up. [^1]';
      expect(flat(t, 2)).toEqual([['The [2019] base case sets the test for the lock-up.', [1]]]);
      // names no source: shown, not hidden
      expect(flat('The ratio is 1.25x. [^3]', 2)).toEqual([['The ratio is 1.25x. [^3]', []]]);
      expect(flat('Clause [0] applies. [^1]', 2)).toEqual([['Clause [0] applies.', [1]]]);
      expect(splitCited('Amount [100] m. [^1] Then [2] more.', 1).map((p) => p.text).join('')).toBe(
        'Amount [100] m. Then [2] more.');
    });
    it('nothing typed is ever lost, whatever the brackets', () => {
      for (const t of ['[1, 2] and [ 1 ] and [1-2] and [a] and [] and [[^1]]', 'x [9999999999999999999] y',
        '[^1][^1][^1] repeated', 'A [^1] B [^2] C [^3] D']) {
        for (const n of [0, 1, 2, 3]) {
          const kept = splitCited(t, n).map((p) => p.text).join('');
          const expected = t.replace(/\s*\[\^(\d+)\]/g, (m, d) => (+d >= 1 && +d <= n ? '' : m));
          expect(kept.replace(/\s+/g, ' ').trim()).toBe(expected.replace(/\s+/g, ' ').trim());
        }
      }
    });
  });


});

it('joins finding paragraphs and removes numeric citation markers', () => {
  expect(stripMarkers('A 1.3x test [^1]. Schedule [draft] applies.'))
    .toBe('A 1.3x test. Schedule [draft] applies.');
});

describe('findQuote', () => {
  const page = 'The facility\nmatures on 31 March 2027.  Interest is SOFR + 2.5%.';
  it('finds a quote written exactly as the page has it', () => {
    expect(findQuote(page, 'Interest is SOFR + 2.5%.')).toBe(true);
  });
  it('does not find a quote that differs in case', () => {
    expect(findQuote(page, 'interest is SOFR + 2.5%.')).toBe(false);
  });
  it('does not find a quote that differs in spacing or line breaks', () => {
    expect(findQuote(page, 'The facility matures')).toBe(false);
    expect(findQuote(page, 'March 2027. Interest')).toBe(false);
  });
  it('does not find an empty or blank quote', () => {
    expect(findQuote(page, '')).toBe(false);
    expect(findQuote(page, '   ')).toBe(false);
  });
  it('does not find a quote longer than the page', () => {
    expect(findQuote('short', 'short and more')).toBe(false);
  });
});

it('keeps a whole finding link inside the text run before an absence atom', () => {
  const phrase = 'Earlier. See {Revenue fell. Margins too|f_01HZZZZZZZZZZZZZZZZZZZZZZZ} here.';
  expect(splitCited(`${phrase} [^absent] Next.`, 0)).toEqual([
    { text: phrase, refs: [], absent: true },
    { text: ' Next.', refs: [] },
  ]);
});

it('omits absence markers from searchable finding text', () => {
  expect(stripMarkers('Date unknown. [^absent] Rate agreed. [^1]'))
    .toBe('Date unknown. Rate agreed.');
});

it('omits absence markers from editable marker pieces', () => {
  const pieces = markerPieces('Date unknown. [^absent] Rate agreed. [^1]', 1);
  expect(pieces.map(({ text }) => text).join('')).toBe('Date unknown. Rate agreed. [^1]');
  expect(pieces.flatMap(({ ref }) => ref ?? [])).toEqual([1]);
});

it.each([2, 120])('keeps places by position across %i paragraphs', (count) => {
  const sources = [1, 2].map((page) => ({ doc: 'Credit Agreement', docId: 'credit', loc: `p. ${page}` }));
  const paragraphs = Array.from({ length: count }, () => 'The rate applies. [^1]');
  paragraphs[0] = 'The rate applies. [^1] [^3]';
  const original = { paragraphs, sources: [...sources, sources[0]] };
  const renumbered = paragraphs.map(() => 'The rate is fixed. [^2]');
  const corrected = { paragraphs: renumbered, sources: [sources[1], sources[0]] };
  expect(keepsPlaces(original, corrected)).toBe(true);
  expect(keepsPlaces(original, { ...corrected, paragraphs: ['The rate is fixed. [^1]', ...renumbered.slice(1)] }))
    .toBe(false);
  expect(keepsPlaces(original, { ...corrected, paragraphs: renumbered.slice(1) })).toBe(false);
});

describe('keeping places', () => {
  const cell = (loc: string) => ({ doc: 'Model.xlsx', docId: 'd_1', loc }) as Source;
  it('treats a cell reference with other $ signs or case as the same place', () => {
    expect(keepsSourcePlaces([cell('Debt!$B$3')], [cell('debt!B3')])).toBe(true);
    expect(keepsSourcePlaces([cell('Debt!B3')], [cell('Debt!B4')])).toBe(false);
  });
});

// #417: removing an absence marker never joins the words around it.
describe('stripMarkers keeps words apart', () => {
  it('keeps a space when text follows the marker directly', () => {
    expect(stripMarkers('It is not [^absent]required here.')).toBe('It is not required here.');
  });

  it('drops the space before a marker followed by closing punctuation', () => {
    expect(stripMarkers('Found [^absent]; x (none [^absent]) "none [^absent]"')).toBe('Found; x (none) "none"');
  });

  it('drops the space before a marker followed by a closing bracket, brace or curly quote', () => {
    expect(stripMarkers('[a [^absent]] {b [^absent]} \u201cc [^absent]\u201d d [^absent]\u2019'))
      .toBe('[a] {b} \u201cc\u201d d\u2019');
  });

  it('drops the space before a marker that ends a clause or the text', () => {
    expect(stripMarkers('Nothing found [^absent]. Next [^absent]')).toBe('Nothing found. Next');
  });
});

it('keeps words separate when stripping an adjacent model absence marker', () => {
  expect(stripMarkers('First [^absent]Second')).toBe('First Second');
});

it('keeps corrected cells only in the same deal and written tab (#2253)', () => {
  const source = { doc: 'Book.xlsx', docId: 'book', dealId: 'one', loc: 'Sales!A1' };
  expect(keepsSourcePlaces([source], [{ ...source, loc: 'Sales$!A1' }])).toBe(false);
  expect(keepsSourcePlaces([source], [{ ...source, loc: "'sales'!$A$1 · note" }])).toBe(true);
  expect(keepsSourcePlaces([source], [{ ...source, dealId: 'two' }])).toBe(false);
});

it('treats different page-reference spellings as distinct sources', () => {
  const source = { doc: 'Report.pdf', docId: 'report', loc: 'p. 7' };
  expect(keepsSourcePlaces([source], [{ ...source, loc: 'P. 7' }])).toBe(false);
});
