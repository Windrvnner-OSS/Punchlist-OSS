import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { nextPaint } from './hostPaintClock.mjs';
import { openPaint, stagePaint } from './hostPaintFixture.mjs';
import { coldGlyphReference, identifyGlyphs, tracedGlyphReferences, watchGlyphs } from './hostPaintGlyphs.mjs';
import { coldPaintLatency, report, summarize } from './hostPaintReport.mjs';
import { startTrace } from './hostPaintTrace.mjs';

const { values: options } = parseArgs({ options: {
  timing: { type: 'boolean' }, 'app-dir': { type: 'string' }, 'trace-dir': { type: 'string' },
  'suppress-delivery': { type: 'boolean' }, 'hide-glyphs': { type: 'boolean' },
} });
const paced = Array.from({ length: 40 }, (_, index) => `MMMM${index + 1}`);
const burst = Array.from({ length: 8 }, (_, index) => `MMMM${index + 41}`);
const unsent = 'Exact unsent response\nwith a second line.';

async function openDeal(page) {
  const selector = '.qapage [data-q] .q';
  await watchGlyphs(page, selector);
  const finish = await startTrace(page);
  let trace;
  try {
    await page.evaluate(() => {
      const [dealId] = Object.keys(store.get().deals);
      performance.mark('view:cold');
      location.hash = `#qa-${dealId}`;
    });
    await page.locator(selector).first().waitFor({ state: 'visible' });
    await nextPaint(page);
    await page.screenshot();
  } finally {
    trace = await finish();
  }
  const firstRow = page.locator(selector).first();
  const text = await firstRow.textContent();
  const reference = await coldGlyphReference(page, firstRow, text);
  const frames = await identifyGlyphs(page, trace.screenshots, reference);
  const cold = coldPaintLatency(trace.marks, frames, text);
  const portfolio = await portfolioSeed(page);
  const firstId = await firstRow.evaluate((cell) => cell.closest('[data-q]').dataset.q);
  assert.equal(firstId, portfolio.first, 'The cold compositor sample must be Q1.');
  return { cold, coldTrace: trace, ...portfolio };
}

async function portfolioSeed(page) {
  return page.evaluate(() => {
    const state = store.get();
    const questions = Object.values(state.questions);
    if (questions.length !== 2000 || Object.keys(state.findings).length !== 120
      || Object.keys(state.conflicts).length !== 0) throw new Error('Unexpected paint portfolio.');
    const { questions: rows, findings } = window.paint.project();
    return {
      seed: { rows, findings },
      first: questions.find((question) => question.n === 1).id,
      second: questions.find((question) => question.n === 2).id,
    };
  });
}

async function focusEditor(page, second) {
  await page.locator(`[data-q="${second}"]`).click();
  await page.evaluate(() => window.paint.hold(true));
  const field = page.getByRole('textbox', { name: 'Response', exact: true });
  await field.fill(unsent);
  await field.evaluate((node) => {
    node.focus();
    node.setSelectionRange(3, 11);
    window.heldEditor = node;
  });
  return field;
}

async function checkEditor(page) {
  const result = await page.evaluate(() => {
    const node = window.heldEditor;
    return {
      active: document.activeElement === node, value: node.value, start: node.selectionStart, end: node.selectionEnd,
      writes: window.paint.editorWrites(),
    };
  });
  assert.deepEqual(result, { active: true, value: unsent, start: 3, end: 11, writes: 0 });
}

async function conflicts(page, field, second) {
  const peer = (text) => page.evaluate(([id, text]) => window.paint.peerResponse(id, text), [second, text]);
  const response = () => page.evaluate((id) => window.paint.response(id), second);
  await peer('Peer response one');
  await page.getByText('Changed elsewhere', { exact: false }).waitFor();
  assert.equal(await field.inputValue(), unsent);
  await page.getByRole('button', { name: 'Take Theirs', exact: false }).click();
  assert.equal(await field.inputValue(), 'Peer response one');
  assert.equal(await response(), 'Peer response one');
  assert.equal(await page.evaluate(() => window.paint.editorWrites()), 0);
  await field.fill(unsent);
  await peer('Peer response two');
  await page.getByText('Changed elsewhere', { exact: false }).waitFor();
  assert.equal(await field.inputValue(), unsent);
  await page.getByRole('button', { name: 'Keep Mine', exact: false }).click();
  await page.waitForFunction(([id, expected]) => window.paint.response(id) === expected, [second, unsent]);
  assert.equal(await field.inputValue(), unsent);
}

async function measure(stage, mode, focused) {
  const { app, page } = await openPaint(stage[mode], stage.clone(`${mode}-${focused}`));
  try {
    if (options['hide-glyphs']) {
      await page.addStyleTag({ content: '.qapage [data-q] .q { color: transparent !important }' });
    }
    const { cold, coldTrace, first, second, seed } = await openDeal(page);
    const field = focused ? await focusEditor(page, second) : null;
    const selector = `[data-q="${first}"] .q`;
    await page.locator(selector).waitFor({ state: 'visible' });
    await page.evaluate((id) => {
      window.paint.target(id);
      window.paint.update('MMMM0');
    }, first);
    await nextPaint(page);
    const references = await tracedGlyphReferences(page, selector, ['MMMM0', ...paced, ...burst]);
    await watchGlyphs(page, selector);
    const finish = await startTrace(page);
    let trace;

    try {
      if (options['suppress-delivery'] && mode === 'candidate') await page.evaluate(() => window.paint.suppress());
      for (const value of paced) {
        await page.evaluate((text) => window.paint.update(text), value);
        await nextPaint(page);
        assert.equal(await page.locator(selector).textContent(), value, 'The row did not receive its update');
        if (field) await checkEditor(page);
        await page.screenshot();
      }
      await page.evaluate((values) => {
        for (const value of values) window.paint.update(value);
      }, burst);
      await nextPaint(page);
      if (field) await checkEditor(page);
      await page.screenshot();
    } finally {
      trace = await finish();
    }
    if (options['trace-dir']) {
      fs.mkdirSync(options['trace-dir'], { recursive: true });
      fs.writeFileSync(path.join(options['trace-dir'], `${mode}-${focused ? 'focused' : 'ordinary'}.json`),
        JSON.stringify({ ...trace, cold: coldTrace }));
    }
    const { marks, screenshots, intervals } = trace;
    const frames = await identifyGlyphs(page, screenshots, references);
    if (process.env.PAINT_DUMP) fs.writeFileSync(`${process.env.PAINT_DUMP}-${mode}-${focused}.json`, JSON.stringify({ frames, marks, paced, burst }));
    const payloads = await page.evaluate(() => window.paint.payloads());
    const result = summarize({ mode, focused, cold, paced, burst, frames, marks, intervals, payloads });
    if (field) await conflicts(page, field, second);
    return { result, seed };
  } finally {
    await app.close();
  }
}

const stage = await stagePaint(options['app-dir'] ? path.resolve(options['app-dir']) : undefined);
try {
  const results = [];
  for (const focused of [false, true]) {
    const baseline = await measure(stage, 'baseline', focused);
    const candidate = await measure(stage, 'candidate', focused);
    assert.deepEqual(candidate.seed, baseline.seed);
    results.push(baseline.result, candidate.result);
  }
  process.exitCode = report(results, options.timing) ? 0 : 1;
} finally {
  stage.clean();
}
