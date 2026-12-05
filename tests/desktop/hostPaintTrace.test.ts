import { expect, it } from 'vitest';
import { parseTrace } from './hostPaintTrace.mjs';

it('retains every renderer long task even when durations repeat and timestamps arrive out of order', () => {
  const trace = parseTrace([
    { name: 'view:dom:MMMM1', pid: 4, ts: 1_000_000 },
    { name: 'view:long:62.5', pid: 4, ts: 1_200_000 },
    { name: 'view:long:95', pid: 5, ts: 1_100_000 },
    { name: 'view:long:62.5', pid: 4, ts: 1_000_000 },
    { name: 'view:long:80', pid: 4, ts: 1_100_000 },
  ]);
  expect(trace.stalls).toEqual([{ at: 1000, ms: 62.5 }, { at: 1100, ms: 80 }, { at: 1200, ms: 62.5 }]);
  expect(trace.marks['view:dom:MMMM1']).toBe(1000);
});

it('retains observed stalls when other renderer timing marks are absent', () => {
  const trace = parseTrace([{ name: 'view:long:83', pid: 5, ts: 100_000 }]);
  expect(trace.stalls).toEqual([{ at: 100, ms: 83 }]);
});

it('records a display-frame gap past 50 ms as a stall even when no renderer task ran long', () => {
  const frame = (ts: number, deltaUs: number) => ({
    name: 'ExternalBeginFrameSource::OnBeginFrame', pid: 7, ts,
    args: { begin_frame_args: { interval_delta_us: deltaUs } },
  });
  const events = [{ name: 'view:publish:A', pid: 7, ts: 1000 }, frame(2000, 16_667), frame(250_000, 215_000)];
  const trace = parseTrace(events);
  expect(trace.stalls).toEqual([]);
  expect(trace.frameStalls).toEqual([{ at: 35, ms: 215 }]);
});
