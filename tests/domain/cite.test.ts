// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { Source } from '../../src/domain/model';
import {
  findQuote, keepsPlaces, keepsSourcePlaces, markerPieces,
  sentenceProblems,
  splitCited, stripMarkers,
} from '../../src/domain/cite';

const flat = (t: string, n = 3) => splitCited(t, n).map((p) => [p.text, p.refs]);
describe('citation markers', () => {
  it('a marker supports the sentence before it, never the one after', () => {
    expect(flat('The draft sets the lock-up at 1.25x. [^1] The signed term sheet has 1.30x. [^2]')).toEqual([
      ['The draft sets the lock-up at 1.25x.', [1]], [' ', []], ['The signed term sheet has 1.30x.', [2]],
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
  it('uncited sentences before a cited one stay uncited', () => {
    expect(flat('Background first. More background. The point that matters. [^2] Afterthought.')).toEqual([
      ['Background first. More background. ', []], ['The point that matters.', [2]], [' Afterthought.', []],
    ]);
  });
  it('several markers in a row all support that sentence; a marker before the period means the same', () => {
    expect(flat('Both documents agree. [^1][^2]')).toEqual([['Both documents agree.', [1, 2]]]);
    expect(flat('Both documents agree. [^1] [^2] Next.')).toEqual([['Both documents agree.', [1, 2]], [' Next.', []]]);
    expect(flat('The draft sets 1.25x [^1]. The term sheet has 1.30x [^2].')).toEqual([['The draft sets 1.25x', [1]],
      ['. ', []], ['The term sheet has 1.30x', [2]], ['.', []]]);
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

  describe('where a sentence starts', () => {
    it('an abbreviation or a decimal does not end a sentence', () => {
      expect(flat('Background. The ratio is approx. 1.25x under cl. 4.2 of the draft. [^1]',
        1)).toEqual([['Background. ', []], ['The ratio is approx. 1.25x under cl. 4.2 of the draft.', [1]]]);
      expect(flat('First. The term sheet (see para. 6) has 1.30x. [^2]', 2)).toEqual([['First. ', []],
        ['The term sheet (see para. 6) has 1.30x.', [2]]]);
      expect(flat('Intro. It is set out there (see p. 6.) [^1]', 1)).toEqual([['Intro. ', []],
        ['It is set out there (see p. 6.)', [1]]]);
      expect(flat('Proseware Inc. signed on Nov. 3, 2026 and e.g. the sponsor agreed. [^1]',
        1)).toEqual([['Proseware Inc. signed on Nov. 3, 2026 and e.g. the sponsor agreed.', [1]]]);
    });
    it('a sentence that starts with a number is still its own sentence', () => {
      expect(flat('The ratio is high. 2026 accounts show the same. [^1]', 1)).toEqual([['The ratio is high. ', []],
        ['2026 accounts show the same.', [1]]]);
    });
    it('a marker in mid-sentence supports the words since the previous marker', () => {
      expect(flat('The draft [^1] sets 1.25x and the term sheet [^2] has 1.30x.', 2)).toEqual([['The draft', [1]], [' ',
        []], ['sets 1.25x and the term sheet', [2]], [' has 1.30x.', []]]);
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

describe('required sentence citations', () => {
  const source = { doc: 'Facility agreement', docId: 'facility', loc: 'p. 3', quote: 'The margin is 3.5%.' };

  it('accepts end citations around punctuation without breaking decimals or clause abbreviations', () => {
    expect(sentenceProblems('Under cl. 4. The margin is 3.5%. [^1] Interest accrues [^1].', [source])).toEqual([]);
  });

  it('keeps a claim ending in a class letter separate from the cited claim', () => {
    const text = 'The payment is due in Class C. The fee is 2%. [^1]';
    expect(sentenceProblems(text, [source])).toEqual([
      expect.stringMatching(/Sentence 1.*The payment.*needs an end citation/),
    ]);
    const parts = splitCited(text, 1);
    expect(parts).toEqual([
      { text: 'The payment is due in Class C. ', refs: [] }, { text: 'The fee is 2%.', refs: [1] },
    ]);
    expect(parts.map(({ text }) => text).join('')).toBe('The payment is due in Class C. The fee is 2%.');
  });

  it.each(['c. Smith signed.', 'Dr. Smith signed.'])('keeps the name in "%s" with its claim', (claim) => {
    const text = `${claim} [^1]`;
    expect(sentenceProblems(text, [source])).toEqual([]);
    expect(flat(text, 1)).toEqual([[claim, [1]]]);
    const after = `The witness agreed. [^1] ${text}`;
    expect(sentenceProblems(after, [source])).toEqual([]);
    const parts = splitCited(after, 1);
    expect(parts).toEqual([
      { text: 'The witness agreed.', refs: [1] }, { text: ' ', refs: [] }, { text: claim, refs: [1] },
    ]);
    expect(parts.map(({ text }) => text).join('')).toBe(`The witness agreed. ${claim}`);
  });

  it.each(['e.g.', 'i.e.'])('keeps the phrase after %s with its claim', (abbreviation) => {
    const claim = `Required documents include, ${abbreviation} EBITDA schedules.`;
    expect(sentenceProblems(`${claim} [^1]`, [source])).toEqual([]);
    expect(flat(`${claim} [^1]`, 1)).toEqual([[claim, [1]]]);
  });

  it.each([
    'No. 5 applies.',
    'Art. 5 applies.',
    'Sec. 4 applies.',
    'Acme Co. Smith signed.',
    'The agreement dates to c. 2020.',
  ])('does not split the cited claim "%s"', (claim) => {
    const text = `${claim} [^1]`;
    expect(sentenceProblems(text, [source])).toEqual([]);
    expect(flat(text, 1)).toEqual([[claim, [1]]]);
  });

  it('keeps c. attached to the year before a new sentence', () => {
    const text = 'The agreement dates to c. 2020. The fee is fixed. [^1]';
    expect(sentenceProblems(text, [source])).toEqual([
      expect.stringMatching(/Sentence 1.*c\. 2020\..*needs an end citation/),
    ]);
    expect(flat(text, 1)).toEqual([
      ['The agreement dates to c. 2020. ', []], ['The fee is fixed.', [1]],
    ]);
  });

  it('keeps a claim ending in quoted parentheses separate from the cited claim', () => {
    const first = 'The director repeated (“The fee is 2%.”)';
    const second = 'The payment is due.';
    const text = `${first} ${second} [^1]`;
    expect(sentenceProblems(text, [source])).toEqual([
      expect.stringMatching(/Sentence 1.*The director.*needs an end citation/),
    ]);
    expect(flat(text, 1)).toEqual([[`${first} `, []], [second, [1]]]);
  });

  it('accepts a citation before punctuation inside quoted parentheses', () => {
    const text = 'The director repeated (“The fee is 2% [^1].”) The payment is due. [^1]';
    expect(sentenceProblems(text, [source])).toEqual([]);
  });

  it('names the uncited sentence among 200 sentences, including before an absent sentence', () => {
    const sentences = Array.from({ length: 200 }, () => 'The margin is 3.5%. [^1]');
    sentences[98] = 'The reset date is unknown.';
    sentences[99] = 'The floor is unknown. [^absent]';
    expect(sentenceProblems(sentences.join(' '), [source])).toEqual([
      expect.stringMatching(/Sentence 99.*The reset date/),
    ]);
  });

  it('accepts an absent sentence without sources and strips the label on export', () => {
    const text = 'The reset date is unknown. [^absent]';
    expect(sentenceProblems(text, [])).toEqual([]);
    expect(splitCited(text, 0)).toEqual([{ text: 'The reset date is unknown.', refs: [], absent: true }]);
    expect(stripMarkers(text)).toBe('The reset date is unknown.');
  });

  it('keeps a finding link intact when splitting out an absent sentence', () => {
    const phrase = 'See {Revenue fell. Margins too|f_01HZZZZZZZZZZZZZZZZZZZZZZZ} here.';
    expect(splitCited(`Earlier. ${phrase} [^absent] Next.`, 0)).toEqual([
      { text: 'Earlier. ', refs: [] },
      { text: phrase, refs: [], absent: true },
      { text: ' Next.', refs: [] },
    ]);
  });

  it.each([undefined, '   '])('reports a source with a missing or blank quote (%s)', (quote) => {
    expect(sentenceProblems('The margin is 3.5%. [^1][^2]', [source, { ...source, quote }])).toEqual([
      expect.stringMatching(/Sentence 1.*The margin is.*source 2.*quote/),
    ]);
  });

  it('counts an explicitly cited clause ending as its own sentence', () => {
    expect(sentenceProblems('See cl. 4. [^1] The reset date is unknown.', [source])).toEqual([
      expect.stringMatching(/Sentence 2.*The reset date/),
    ]);
  });

  it('reports all missing quotes across 2,000 citations to 200 documents', () => {
    const subjects = ['The margin', 'The floor', 'The interest rate', 'The default rate'];
    const sources = Array.from({ length: 2_000 }, (_, index) => ({
      ...source,
      docId: `facility-${index % 200}`,
      loc: `p. ${Math.floor(index / 200) + 1}`,
      quote: index % 10 === 0 ? undefined : source.quote,
    }));
    const text = sources.map((_, index) => `${subjects[index % 4]} is 3.5%. [^${index + 1}]`).join(' ');
    const problems = sentenceProblems(text, sources);
    expect(problems).toHaveLength(200);
    expect(problems[0]).toMatch(/Sentence 1.*source 1 needs a quote/);
    expect(problems.at(-1)).toMatch(/Sentence 1991.*source 1991 needs a quote/);
  });

  it('requires an end marker even when a sentence has a mid-sentence citation', () => {
    expect(sentenceProblems('The margin [^1] is 3.5%. Next clause applies. [^1]', [source])).toEqual([
      expect.stringMatching(/Sentence 1.*The margin/),
    ]);
  });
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
