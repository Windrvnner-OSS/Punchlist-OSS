function referenceEvidence(value, references, referenceFrames) {
  const reference = references.find((entry) => entry.value === value);
  const equalCrops = [];
  const equalRawBytes = [];
  if (reference) {
    const raw = Buffer.from(reference.data, 'base64');
    for (const other of references) {
      if (other === reference) continue;
      if (raw.equals(Buffer.from(other.data, 'base64'))) equalRawBytes.push(other.value);
      if (reference.pixels && other.pixels && reference.pixels.length === other.pixels.length
        && reference.pixels.every((channel, index) => channel === other.pixels[index])) {
        equalCrops.push(other.value);
      }
    }
  }
  const index = referenceFrames.findIndex((frame) => frame.value === value);
  const nearby = index < 0 ? [] : referenceFrames.slice(Math.max(0, index - 1), index + 2);
  return { equalCrops, equalRawBytes, referenceFrames: nearby };
}

/** The recorded stalls (long tasks or display-frame gaps) that overlap the span from one time to another. */
export function stallsDuring(stalls, from, to) {
  return stalls.filter(({ at, ms }) => at <= to && at + ms >= from);
}

export function describeMissingEvidence({ mode, focused, value, marks, frames, references, referenceFrames,
  stalls, frameStalls = [], next, diagnosticError }) {
  const times = {
    publish: marks[`view:publish:${value}`],
    received: marks[`view:receipt:${value}`],
    dom: marks[`view:dom:${value}`],
    next,
  };
  const missingMarks = Object.keys(times).filter((key) => !Number.isFinite(times[key]));
  for (const key of missingMarks) times[key] = null;
  // #1739: Keep the available side of the diagnostic window when either timing mark is missing.
  const start = times.dom === null ? -Infinity : times.dom - 100;
  const end = times.next === null ? Infinity : times.next + 600;
  const inWindow = ({ at }) => at >= start && at <= end;
  // #1739: A stall can start before the window and still delay a mark inside it.
  return JSON.stringify({
    mode, focused, value, ...times, missingMarks,
    frames: frames.filter(inWindow),
    ...referenceEvidence(value, references, referenceFrames),
    stalls: stallsDuring(stalls, start, end),
    frameStalls: stallsDuring(frameStalls, start, end),
    diagnosticError,
  });
}
