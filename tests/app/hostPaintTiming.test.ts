import { expect, it, vi } from 'vitest';
// @ts-expect-error The Electron paint adapter runs as JavaScript in the fixture build.
import { paintWindow } from '../desktop/hostPaintWindow.mjs';
// @ts-expect-error The desktop paint report is a standalone JavaScript module.
import { coldPaintLatency, summarize } from '../desktop/hostPaintReport.mjs';
// @ts-expect-error The desktop trace reader is a standalone JavaScript module.
import { parseTrace } from '../desktop/hostPaintTrace.mjs';
import { make, emptyDeal } from './dealKit';
import { replaceFixtureSource } from '../desktop/fixtureSource';
import { CreateQuestion } from '../../src/app/commands/questions';

it('marks candidate receipt before decoding the question patch', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  expect((await store.dispatch(CreateQuestion, { dealId, text: 'Original' })).ok).toBe(true);
  const [id] = Object.keys(store.get().questions);
  paintWindow(store, 'candidate');
  const { paint } = window as unknown as { paint: { target(id: string): void; update(text: string): void } };
  paint.target(id);
  let markedAtDecode = false;
  const parse = JSON.parse;
  const marks = vi.spyOn(performance, 'mark');
  const reading = vi.spyOn(JSON, 'parse').mockImplementation((encoded, reviver) => {
    const parsed = parse(encoded, reviver);
    if (parsed?.buckets?.questions?.upserts[id]?.text === 'MMMM1') {
      markedAtDecode = marks.mock.calls.some(([name]) => name === 'view:receipt:MMMM1');
    }
    return parsed;
  });
  try {
    paint.update('MMMM1');
    expect(markedAtDecode).toBe(true);
  } finally {
    reading.mockRestore();
    marks.mockRestore();
    store.dispose();
  }
});

it('times cold open to visible glyphs and reads the frame interval from the measured renderer', () => {
  const text = 'Executed facility agreement';
  const { marks, intervals } = parseTrace([
    { pid: 1, ts: 1000, name: 'view:cold' },
    { pid: 1, ts: 2700, name: `view:dom:${text}` },
    { pid: 1, ts: 9000, name: 'view:seed serialization finished' },
    { pid: 1, ts: 3000, name: 'ExternalBeginFrameSource::OnBeginFrame',
      args: { begin_frame_args: { interval_delta_us: 16_666 } } },
    { pid: 2, ts: 3100, name: 'ExternalBeginFrameSource::OnBeginFrame',
      args: { begin_frame_args: { interval_delta_us: 33_333 } } },
  ]);
  expect(intervals).toEqual([16.666]);
  expect(coldPaintLatency(marks, [
    { at: 2, value: text },
    { at: 3, value: 'Another row' },
    { at: 4, value: text },
    { at: 5, value: text },
  ], text)).toBe(3);
});

it('rejects a candidate paint report when an update was published but never received', () => {
  const evidence = {
    mode: 'candidate', focused: false, cold: 3, paced: ['first'], burst: ['last'],
    frames: [{ at: 3, value: 'first' }, { at: 7, value: 'last' }],
    marks: {
      'view:publish:first': 0, 'view:receipt:first': 1, 'view:dom:first': 2,
      'view:publish:last': 4, 'view:dom:last': 6,
    },
    intervals: [16.666], payloads: [],
  };
  expect(summarize(evidence).samples).toHaveLength(1);
  const { 'view:receipt:first': _missing, ...marks } = evidence.marks;
  expect(() => summarize({ ...evidence, marks })).toThrow('Missing evidence for candidate/false/first');
});

it('substitutes fixture source literally after normalizing CRLF', () => {
  expect(replaceFixtureSource('before\r\nanchor\r\nafter', 'anchor', '$& $1')).toBe('before\n$& $1\nafter');
});
