type Glyph = string | null;
type Score = { value: Glyph; score: number };

export type PaintFrame = { at: number; value: Glyph };
export type PaintMarks = Record<string, number | undefined>;
export type PaintStall = { at: number; ms: number };
export type GlyphEvidence = {
  frames: (PaintFrame & { winner: Score; runnerUp: Score | null; ties: Glyph[] })[];
  references: { value: Glyph; data: string; pixels: number[] }[];
};

export type PaintDiagnosticContext = {
  references: { value: Glyph; data: string; pixels?: number[] }[];
  referenceFrames: PaintFrame[];
  stalls: PaintStall[];
  frameStalls?: PaintStall[];
};

export function describeMissingEvidence(input: PaintDiagnosticContext & {
  frames: PaintFrame[];
  mode: string;
  focused: boolean;
  value: string;
  marks: PaintMarks;
  diagnosticError?: string;
  next: number | undefined;
}): string;
