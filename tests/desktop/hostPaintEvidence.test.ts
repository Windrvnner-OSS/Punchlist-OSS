import { describe, expect, it } from 'vitest';
import { describeMissingEvidence } from './hostPaintEvidence.mjs';

describe('missing paint evidence', () => {
  const value = 'MMMM2';
  const input = {
    mode: 'candidate', focused: true, value, next: 1400,
    marks: { 'view:publish:MMMM2': 980, 'view:receipt:MMMM2': 990, 'view:dom:MMMM2': 1000 },
    frames: [],
    references: [],
    referenceFrames: [],
    stalls: [],
  };

  it('includes both window boundaries and the rankings for blank and neighboring classifications', () => {
    const blank = {
      at: 900, value: null, winner: { value: null, score: 0 }, runnerUp: { value, score: 4 }, ties: [],
    };
    const neighbor = {
      at: 2000, value: 'MMMM1', winner: { value: 'MMMM1', score: 0 },
      runnerUp: { value, score: 0 }, ties: ['MMMM1', value],
    };
    const overlapping = { at: 899, ms: 60 };
    const evidence = JSON.parse(describeMissingEvidence({
      ...input, frames: [{ ...blank, at: 899 }, blank, neighbor, { ...neighbor, at: 2001 }],
      stalls: [{ at: 839, ms: 60 }, overlapping, { at: 2000, ms: 63 }, { at: 2001, ms: 70 }],
    }));
    expect(evidence).toMatchObject({
      mode: 'candidate', focused: true, value, publish: 980, received: 990, dom: 1000, next: 1400,
      frames: [blank, neighbor], stalls: [overlapping, { at: 2000, ms: 63 }],
    });
  });

  it('reports missing marks and retains frames when neither window bound is available', () => {
    const frame = {
      at: 1200, value, winner: { value, score: 0 }, runnerUp: null, ties: [],
    };
    const evidence = JSON.parse(describeMissingEvidence({
      ...input, marks: { 'view:dom:MMMM2': NaN }, next: NaN, frames: [frame],
    }));
    expect(evidence).toMatchObject({
      publish: null, received: null, dom: null, next: null,
      missingMarks: ['publish', 'received', 'dom', 'next'], frames: [frame],
    });
  });

  it('reports decoded crop and raw-byte matches separately and shows adjacent reference times', () => {
    const evidence = JSON.parse(describeMissingEvidence({
      ...input,
      references: [
        { value: 'MMMM1', data: 'YQ==', pixels: [1, 2, 3, 255] },
        { value, data: 'YQ', pixels: [1, 2, 3, 255] },
        { value: 'MMMM3', data: 'Yg==', pixels: [1, 2, 3, 255] },
        { value: 'MMMM4', data: 'Yw==', pixels: [1, 9, 3, 255] },
      ],
      referenceFrames: [
        { value: 'MMMM1', at: 10 }, { value, at: 20 }, { value: 'MMMM3', at: 30 }, { value: 'MMMM4', at: 40 },
      ],
    }));
    expect(evidence).toMatchObject({
      equalCrops: ['MMMM1', 'MMMM3'], equalRawBytes: ['MMMM1'],
      referenceFrames: [{ value: 'MMMM1', at: 10 }, { value, at: 20 }, { value: 'MMMM3', at: 30 }],
    });
  });

  it('reports an empty window when no frame is in range', () => {
    const evidence = JSON.parse(describeMissingEvidence(input));
    expect(evidence.frames).toEqual([]);
  });
});
