import type { Page } from 'playwright';
import type { PaintMarks, PaintStall } from './hostPaintEvidence.mjs';

export function startTrace(page: Page): Promise<() => Promise<PaintTrace>>;

export function startMeasurementTrace(page: Page): Promise<() => Promise<PaintTrace>>;

export function parseTrace(events: {
  name: string;
  pid: number;
  ts: number;
  args?: { snapshot?: string; begin_frame_args?: { interval_delta_us?: number } };
}[]): PaintTrace;

export type PaintTrace = {
  marks: PaintMarks;
  screenshots: { at: number; data: string }[];
  intervals: number[];
  stalls: PaintStall[];
  frameStalls: PaintStall[];
};
