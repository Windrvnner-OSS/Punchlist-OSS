import { expect, it } from 'vitest';
import { withoutDraftCredits } from '../../src/backend/draftReply';
import type { LenientUnit } from '../../src/backend/citationUnits';
import { qid } from './reviewKit';

const source = (doc: string) => ({ doc, docId: doc, loc: 'p. 1' });
const sources = ['A', 'B', 'C'].map(source);
const shown = qid(12);
const credit: LenientUnit = { sentence: `From ${shown}. Extra wording.`, cites: [1, 2] };
const quarter: LenientUnit = { sentence: 'COD is Q3 2027.', cites: [2] };
const retained: LenientUnit = { sentence: 'Date unknown.', cites: [], absent: true };

it.each([[credit, quarter, retained], [quarter, credit, retained]])(
  'drops a whole credited unit and renumbers only its exclusive source',
  (...paragraph) => {
    expect(withoutDraftCredits({ units: [paragraph], sources }, [shown])).toEqual({
      units: [[{ sentence: 'COD is Q3 2027.', cites: [1] }, retained]],
      sources: [sources[1], sources[2]],
    });
  },
);

it('removes a paragraph that only credits an earlier response', () => {
  expect(withoutDraftCredits({ units: [[credit]], sources: sources.slice(0, 2) }, [shown])).toEqual({
    units: [], sources: [],
  });
});

it('keeps a quarter and unshown ids without editing the reply', () => {
  const reply = { units: [[quarter], [{ sentence: `See ${qid(13)}.`, cites: [3] }]], sources };
  expect(withoutDraftCredits(reply, [shown])).toBe(reply);
});

it('keeps a removed credit’s source when a raw unit still cites it', () => {
  const raw: LenientUnit = { sentence: 'See the terms. [^2]', cites: [], raw: true };
  expect(withoutDraftCredits({ units: [[credit, raw]], sources }, [shown])).toEqual({
    units: [[{ ...raw, sentence: 'See the terms. [^1]' }]],
    sources: [sources[1], sources[2]],
  });
});
