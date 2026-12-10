/** Combines the present stop signals in order, preserving a lone signal's identity. */
export function mergeStopSignals(first: AbortSignal | undefined, last: AbortSignal): AbortSignal;
export function mergeStopSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined;
export function mergeStopSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((signal) => signal !== undefined);
  return present.length > 1 ? AbortSignal.any(present) : present[0];
}
