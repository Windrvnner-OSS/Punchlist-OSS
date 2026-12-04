import { expect, expectTypeOf, it } from 'vitest';
import { summarize } from './hostPaintReport.mjs';

const frames = [
  { at: 133, value: 'MMMM1' },
  { at: 422, value: 'MMMM2' },
  { at: 761, value: 'MMMM4' },
];
const emptyContext = { references: [], referenceFrames: [], stalls: [] };
const input = {
  diagnosticContext: emptyContext,
  mode: 'baseline', focused: true, cold: 82,
  paced: ['MMMM1', 'MMMM2'], burst: ['MMMM3', 'MMMM4'],
  frames,
  marks: {
    'view:publish:MMMM1': 90, 'view:receipt:MMMM1': 91, 'view:dom:MMMM1': 100,
    'view:publish:MMMM2': 370, 'view:receipt:MMMM2': 371, 'view:dom:MMMM2': 380,
    'view:publish:MMMM3': 710, 'view:dom:MMMM4': 720,
  },
  intervals: [16.667, 16.667], payloads: { MMMM1: 101, MMMM2: 102 },
};

it('includes diagnostics from the missing paced sample in the assertion message', async () => {
  const winner = { value: 'MMMM1', score: 0 };
  const runnerUp = { value: 'MMMM2', score: 0 };
  const misclassified = { at: 422, value: winner.value, winner, runnerUp, ties: ['MMMM1', 'MMMM2'] };
  const stalls = [{ at: 380, ms: 61 }];
  const diagnose = async () => ({
    frames: [misclassified],
    references: [
      { value: 'MMMM1', data: 'YQ==', pixels: [1, 2, 3, 255] },
      { value: 'MMMM2', data: 'YQ==', pixels: [1, 2, 3, 255] },
    ],
  });
  const diagnosticContext = {
    ...emptyContext,
    stalls,
    referenceFrames: [{ at: 14, value: 'MMMM1' }, { at: 20, value: 'MMMM2' }],
  };

  const error = await Promise.resolve()
    .then(() => summarize({ ...input, frames: [frames[0], frames[2]], diagnosticContext, diagnose }))
    .catch((failure: Error) => failure);
  expect(error).toBeInstanceOf(Error);
  const prefix = 'Missing evidence for baseline/true/MMMM2: ';
  const message = (error as Error).message;
  expect(message.startsWith(prefix)).toBe(true);
  expect(JSON.parse(message.slice(prefix.length))).toMatchObject({
    publish: 370, received: 371, dom: 380, next: 710, frames: [misclassified], stalls,
    equalCrops: ['MMMM1'], equalRawBytes: ['MMMM1'],
    referenceFrames: [{ at: 14, value: 'MMMM1' }, { at: 20, value: 'MMMM2' }],
  });
});

it('returns the existing report for a complete run without collecting diagnostics', async () => {
  const diagnose = async () => {
    throw new Error('Unexpected diagnostic collection');
  };
  expect(await summarize({ ...input, diagnose })).toEqual({
    mode: 'baseline', focused: true, cold: 82,
    samples: [
      { value: 'MMMM1', publish: 90, received: 91, dom: 100, frame: 133, ms: 43 },
      { value: 'MMMM2', publish: 370, received: 371, dom: 380, frame: 422, ms: 52 },
    ],
    payloads: { MMMM1: 101, MMMM2: 102 }, displayed: ['MMMM4'], coalesced: ['MMMM3'],
    p50: 43, p95: 52, max: 52, displayFrame: 16.667, intervals: [16.667, 16.667],
  });
});

it('preserves the missing-evidence assertion when the renderer closes', async () => {
  const diagnose = async () => {
    throw new Error('page.evaluate: renderer closed');
  };
  const misclassified = { at: 422, value: 'MMMM1' };
  const stalls = [{ at: 380, ms: 61 }];
  const referenceFrames = [{ at: 14, value: 'MMMM1' }, { at: 20, value: 'MMMM2' }];
  const references = [{ value: 'MMMM1', data: 'YQ==' }, { value: 'MMMM2', data: 'YQ==' }];
  const failure = await summarize({
    ...input,
    frames: [frames[0], misclassified, frames[2]],
    diagnosticContext: { stalls, references, referenceFrames },
    diagnose,
  }).catch((error: unknown) => error);

  expect(failure).toMatchObject({ code: 'ERR_ASSERTION' });
  const prefix = 'Missing evidence for baseline/true/MMMM2: ';
  const message = (failure as Error).message;
  expect(message.startsWith(prefix)).toBe(true);
  expect(JSON.parse(message.slice(prefix.length))).toMatchObject({
    mode: 'baseline', focused: true, value: 'MMMM2', publish: 370, received: 371, dom: 380, next: 710,
    frames: [misclassified, frames[2]], stalls, referenceFrames, equalRawBytes: ['MMMM1'],
    diagnosticError: 'Error: page.evaluate: renderer closed',
  });
});

it('types payload sizes by question text', () => {
  expectTypeOf<Parameters<typeof summarize>[0]['payloads']>().toEqualTypeOf<Record<string, number>>();
  expectTypeOf<Awaited<ReturnType<typeof summarize>>['payloads']>().toEqualTypeOf<Record<string, number>>();
});
