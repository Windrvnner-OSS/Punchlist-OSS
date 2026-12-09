import { control } from '../control';

export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / control.limits.charsPerToken);
}

/** A measurement replaces estimates for the history it includes. */
export class RequestCount {
  constructor(private held = 0) {}

  next(estimate: number): number {
    return this.held + estimate;
  }

  record(estimate: number, reported?: number): void {
    this.held = reported ?? this.next(estimate);
  }

  reset(): void {
    this.held = 0;
  }
}
