import assert from 'node:assert/strict';
import { describeMissingEvidence } from './hostPaintEvidence.mjs';
import { identifyGlyphs, rankGlyphs } from './hostPaintGlyphs.mjs';

function percentile(values, fraction) {
  const sorted = [...values].sort((first, second) => first - second);
  return sorted[Math.ceil(fraction * sorted.length) - 1];
}

export function coldPaintLatency(marks, frames, text) {
  const started = marks['view:cold'];
  const committed = marks[`view:dom:${text}`];
  const displayed = frames.find(({ at, value }) => value === text && at >= committed);
  assert.ok(Number.isFinite(started) && started <= committed && displayed,
    'Missing a compositor frame of the cold question.');
  return displayed.at - started;
}

async function missingEvidence(context, diagnose) {
  let ranked;
  try {
    ranked = await diagnose();
  } catch (error) {
    // #1739: A closed renderer can prevent ranking. Preserve the evidence already collected in Node.
    return describeMissingEvidence({ ...context, diagnosticError: String(error) });
  }
  return describeMissingEvidence({ ...context, ...ranked });
}

export async function summarize({ mode, focused, cold, paced, burst, frames, marks, intervals, payloads,
  diagnosticContext, diagnose }) {
  const samples = [];
  for (const [index, value] of paced.entries()) {
    const publish = marks[`view:publish:${value}`];
    const received = marks[`view:receipt:${value}`];
    const dom = marks[`view:dom:${value}`];
    const next = marks[`view:publish:${paced[index + 1] ?? burst[0]}`];
    const displayed = frames.find((frame) => frame.value === value && frame.at >= dom && frame.at < next);
    if (!(Number.isFinite(publish) && publish <= received && received <= dom && displayed)) {
      const evidence = await missingEvidence({ ...diagnosticContext, frames, mode, focused, value, marks, next },
        diagnose);
      assert.fail(`Missing evidence for ${mode}/${focused}/${value}: ${evidence}`);
    }
    samples.push({ value, publish, received, dom, frame: displayed.at, ms: displayed.at - publish });
  }
  const displayed = burst.filter((value) => {
    const dom = marks[`view:dom:${value}`];
    return frames.some((frame) => frame.value === value && frame.at >= dom);
  });
  assert.equal(displayed.at(-1), burst.at(-1), 'The compositor must show the final burst value');
  assert.ok(intervals.length, 'The renderer compositor trace must report its display frame interval');
  const latencies = samples.map(({ ms }) => ms);
  return {
    mode, focused, cold, samples, payloads, displayed, coalesced: burst.filter((value) => !displayed.includes(value)),
    p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), max: Math.max(...latencies),
    displayFrame: percentile(intervals, 0.5), intervals,
  };
}

export async function summarizeMeasurement(page, trace, references, run) {
  const { marks, screenshots, intervals } = trace;
  const frames = await identifyGlyphs(page, screenshots, references);
  const payloads = await page.evaluate(() => window.paint.payloads());
  const diagnosticContext = {
    references: references.references,
    referenceFrames: references.referenceFrames,
    stalls: trace.stalls,
    frameStalls: trace.frameStalls,
  };
  const diagnose = () => rankGlyphs(page, screenshots, references);
  return summarize({
    ...run, frames, marks, intervals, payloads, diagnosticContext, diagnose,
  });
}

export function report(results, timing) {
  for (const result of results) console.log(JSON.stringify(result));
  if (!timing) return true;
  let passed = true;
  for (const focused of [false, true]) {
    const baseline = results.find((run) => run.mode === 'baseline' && run.focused === focused);
    const candidate = results.find((run) => run.mode === 'candidate' && run.focused === focused);
    const threshold = baseline.p95 + baseline.displayFrame;
    const accepts = candidate.p95 <= threshold;
    passed &&= accepts;
    const run = focused ? 'focused' : 'ordinary';
    console.log(`${accepts ? 'PASS' : 'FAIL'} ${run}: ${candidate.p95} ms ≤ ${threshold} ms`);
  }
  return passed;
}
