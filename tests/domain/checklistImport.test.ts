// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { prepareChecklist, sameWording, earlierRewordings } from '../../src/domain/checklistImport';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

describe('reading a checklist from a table', () => {
  it('turns rows into items, carries a section down to the rows under it, and counts empty rows', () => {
    const rows = [['Insurance', 'Insurance is in place'], ['', 'Insurer is rated A- or better'], ['', '  '], ['Model', 'The model is audited']];
    expect(prepareChecklist(rows, { item: 1, section: 0 })).toEqual({ skipped: 1, omitted: [2], items: [
      { text: 'Insurance is in place', section: 'Insurance' }, { text: 'Insurer is rated A- or better', section: 'Insurance' }, { text: 'The model is audited', section: 'Model' }] });
  });
  it('carries a subsection down within its section, and starts each new section with none', () => {
    const rows = [['Finance', 'Model', 'The model is audited'], ['', '', 'Reserves are funded'], ['Legal', '', 'Approvals are in place'], ['', 'Security', 'Shares are pledged']];
    expect(prepareChecklist(rows, { item: 2, section: 0, subsection: 1 }).items).toEqual([
      { text: 'The model is audited', section: 'Finance', subsection: 'Model' }, { text: 'Reserves are funded', section: 'Finance', subsection: 'Model' },
      { text: 'Approvals are in place', section: 'Legal' }, { text: 'Shares are pledged', section: 'Legal', subsection: 'Security' }]);
  });
  it('lists items worded the same, whatever their case', () => {
    const items = [{ text: 'Insurance is in place' }, { text: 'Model audited' }, { text: 'INSURANCE is in place' }];
    expect(sameWording(items)).toEqual([[0, 2]]);
    expect(sameWording([{ text: 'Insurance is in place' }, { text: 'insurance is in place.' }])).toEqual([]);
  });
});

describe('rewordings taken when a list was last brought in', () => {
  const before = [{ text: 'Audited financial statements for the last three years', was: 'Audited financials, last 3 yrs' }, { text: 'Insurance is in place' }];
  it('offers each again for a row that still reads as the file did, matched without case', () => {
    const rows = [{ text: 'Insurance is in place' }, { text: 'AUDITED financials, last 3 yrs' }];
    expect(earlierRewordings(rows, before))
      .toEqual([{ at: 1, text: 'Audited financial statements for the last three years' }]);
    expect(earlierRewordings([{ text: 'Audited financials, last 3 yrs.' }], before)).toEqual([]);
  });
  it('offers nothing for a new list, a row already in the new wording, or a row the file has changed', () => {
    expect(earlierRewordings([{ text: 'Audited financials, last 3 yrs' }], undefined)).toEqual([]);
    expect(earlierRewordings([{ text: 'Audited financial statements for the last three years' }, { text: 'Audited financials, last 2 yrs' }], before)).toEqual([]);
  });
  it('offers an item reworded twice alike as one rewording', () => {
    // a row the file had twice, reworded alike both times, is one rewording, not a split
    const twice = [{ text: 'Long-term service agreement in place.', was: 'LTSA in place', section: 'A' }, { text: 'Long-term service agreement in place.', was: 'LTSA in place', section: 'B' }];
    expect(earlierRewordings([{ text: 'LTSA in place' }, { text: 'LTSA in place' }], twice)).toEqual([{ at: 0, text: 'Long-term service agreement in place.' }, { at: 1, text: 'Long-term service agreement in place.' }]);
  });
  it('offers a saved split in order for a unique source row', () => {
    const was = 'Wetlands and Section 404';
    const parts = [{ text: 'Wetlands delineation complete', was }, { text: 'Section 404 permit in hand', was }];
    expect(earlierRewordings([{ text: was }], parts)).toEqual([{ at: 0, parts: parts.map(({ text }) => text) }]);
  });
  it('keeps every item and section exactly as the file has it', () => {
    const given = ['Board\u2019s \u201Cfee\u201D \u2013 caf\u00E9\u00A0terms', ' 2 years of accounts ', 'Line one\nline two', '\uFB01le?'];
    const rows = given.map((text) => ['Se\u2019ction', text]);
    expect(prepareChecklist(rows, { item: 1, section: 0 }).items.map((i) => [i.section, i.text])).toEqual(
      given.map((text) => ['Se\u2019ction', text]),
    );
  });
});

it('carries section and subsection markers through a portfolio checklist without dropping repeats', () => {
  const questions = portfolioQuestions();
  const blocks = [
    { section: 'Legal', subsection: 'Title', start: 0, end: 770 },
    { section: 'Legal', subsection: 'Consents', start: 770, end: 1520 },
    { section: 'Financial', start: 1520, end: 2210 },
    { section: 'Technical', subsection: 'Acceptance', start: 2210, end: questions.length },
  ];
  const rows: string[][] = [];
  const expected = blocks.flatMap(({ section, subsection, start, end }, block) => {
    const texts = [...questions.slice(start, end), questions[4]];
    texts.forEach((text, index) => {
      if (index % 101 === 0) rows.push(['', '', '  ']);
      const newSection = index === 0 && blocks[block - 1]?.section !== section;
      rows.push([newSection ? section : '', index === 0 ? subsection ?? '' : '', text]);
    });
    return texts.map((text) => subsection ? { text, section, subsection } : { text, section });
  });
  const prepared = prepareChecklist(rows, { item: 2, section: 0, subsection: 1 });
  expect(prepared).toMatchObject({ skipped: 25, items: expected });
  expect(prepared.omitted).toEqual(rows.flatMap((row, at) => row[2] === '  ' ? [at] : []));
});

it('replays group-local wording and leaves ambiguous repeated rows alone', () => {
  const was = 'Provide approval';
  const source = ['A', 'B'].map((section) => ({ text: was, section }));
  const saved = ['A', 'B'].map((section) => ({ text: `Provide approval for ${section}`, section, was }));
  expect(earlierRewordings(source, saved)).toEqual([
    { at: 0, text: saved[0].text }, { at: 1, text: saved[1].text },
  ]);
  const sameGroup = saved.map((item) => ({ ...item, section: 'A' }));
  expect(earlierRewordings([source[0], source[0]], sameGroup)).toEqual([]);
});
