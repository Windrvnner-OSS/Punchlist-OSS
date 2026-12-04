import type { Page } from 'playwright';
import type { GlyphEvidence, PaintDiagnosticContext, PaintFrame, PaintMarks } from './hostPaintEvidence.mjs';
import type { PaintTrace } from './hostPaintTrace.mjs';

export function coldPaintLatency(marks: PaintMarks, frames: PaintFrame[], text: string): number;

export function summarize(input: {
  mode: string;
  focused: boolean;
  cold: number;
  paced: string[];
  burst: string[];
  frames: PaintFrame[];
  marks: PaintMarks;
  intervals: number[];
  payloads: Record<string, number>;
  diagnosticContext: PaintDiagnosticContext;
  diagnose: () => Promise<GlyphEvidence>;
}): Promise<{
  mode: string;
  focused: boolean;
  cold: number;
  samples: { value: string; publish: number; received: number; dom: number; frame: number; ms: number }[];
  payloads: Record<string, number>;
  displayed: string[];
  coalesced: string[];
  p50: number;
  p95: number;
  max: number;
  displayFrame: number;
  intervals: number[];
}>;

export function summarizeMeasurement(page: Page, trace: PaintTrace, references: {
  clip: { x: number; y: number; width: number; height: number };
  references: PaintDiagnosticContext['references'];
  referenceFrames: PaintFrame[];
  traced: true;
}, run: Pick<Parameters<typeof summarize>[0], 'mode' | 'focused' | 'cold' | 'paced' | 'burst'>):
  ReturnType<typeof summarize>;
