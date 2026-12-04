import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
// @ts-expect-error The paint probe's renderer helpers run directly in Node.
import { identifyGlyphs, rankGlyphs } from './hostPaintGlyphs.mjs';
import { summarizeMeasurement } from './hostPaintReport.mjs';
import { startMeasurementTrace } from './hostPaintTrace.mjs';

let browser: Browser;
let page: Page;
// Starting the browser and its first page can pass the 10 second hook limit on a busy runner
const BROWSER_START_MS = 60_000;

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome' });
}, BROWSER_START_MS);

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  page = await browser.newPage({ viewport: { width: 100, height: 100 } });
}, BROWSER_START_MS);

afterEach(async () => {
  await page?.close();
});

it('classifies real JPEGs with blank evidence and colliding glyph ranks', async () => {
  const blank = (await page.screenshot({ type: 'jpeg' })).toString('base64');
  await page.setContent('<span style="font: 24px sans-serif">MMMM</span>');
  const glyph = (await page.screenshot({ type: 'jpeg' })).toString('base64');
  const screenshots = [{ at: 10, data: blank }, { at: 20, data: glyph }];
  const reference = {
    clip: { x: 0, y: 0, width: 100, height: 100 },
    references: [{ value: null, data: blank }, { value: 'MMMM1', data: glyph }, { value: 'MMMM2', data: glyph }],
    traced: true,
  };
  expect(await identifyGlyphs(page, screenshots, reference)).toEqual([{ at: 20, value: 'MMMM1' }]);
  const { frames } = await rankGlyphs(page, screenshots, reference);
  expect(frames).toMatchObject([
    { at: 10, value: null, winner: { value: null, score: 0 }, runnerUp: { value: 'MMMM1' }, ties: [] },
    {
      at: 20, value: 'MMMM1', winner: { value: 'MMMM1', score: 0 },
      runnerUp: { value: 'MMMM2', score: 0 }, ties: ['MMMM1', 'MMMM2'],
    },
  ]);
});

it('returns reference pixels for diagnostics when no frames were captured', async () => {
  const data = (await page.screenshot({ type: 'jpeg' })).toString('base64');
  const reference = {
    clip: { x: 0, y: 0, width: 100, height: 100 },
    references: [{ value: null, data }],
    traced: true,
  };
  expect(await rankGlyphs(page, [], reference)).toMatchObject({
    frames: [],
    references: [{ value: null, data, pixels: expect.any(Array) }],
  });
});

it('disconnects the renderer long-task observer when measurement finishes', async () => {
  await page.evaluate(() => {
    const disconnect = PerformanceObserver.prototype.disconnect;
    PerformanceObserver.prototype.disconnect = function () {
      disconnect.call(this);
      performance.mark('test:observer-disconnected');
    };
  });
  const finish = await startMeasurementTrace(page);
  expect(await page.evaluate(() => performance.getEntriesByName('test:observer-disconnected').length)).toBe(0);
  await finish();
  expect(await page.evaluate(() => performance.getEntriesByName('test:observer-disconnected').length)).toBe(1);
});

it('records a real renderer long task on the same clock as a DOM mark', async () => {
  await page.evaluate(() => Object.assign(window, { paint: { payloads: () => ({ MMMM1: 101 }) } }));
  const blank = (await page.screenshot({ type: 'jpeg' })).toString('base64');
  const finish = await startMeasurementTrace(page);
  await page.evaluate(() => new Promise<void>((resolve) => {
    const entries = new PerformanceObserver((list) => {
      const [mark] = performance.getEntriesByName('view:dom:MMMM1');
      if (!mark || !list.getEntries().some(({ startTime, duration }) =>
        startTime <= mark.startTime && startTime + duration >= mark.startTime)) return;
      entries.disconnect();
      resolve();
    });
    entries.observe({ type: 'longtask' });
    const task = new MessageChannel();
    task.port1.onmessage = () => {
      task.port1.close();
      task.port2.close();
      const started = performance.now();
      performance.mark('view:dom:MMMM1');
      // #1739: Keep this renderer task busy beyond Chromium's 50 ms long-task threshold.
      while (performance.now() - started < 60) {
        // Chromium reports the task once it yields.
      }
    };
    task.port2.postMessage(null);
  }));
  const trace = await finish();
  const at = trace.marks['view:dom:MMMM1'];
  assert.ok(at !== undefined);
  const stall = trace.stalls.find(({ at: start, ms }) => start <= at && start + ms >= at);
  expect(stall).toBeDefined();

  const failure = await summarizeMeasurement(page, { ...trace, screenshots: [{ at, data: blank }] }, {
    clip: { x: 0, y: 0, width: 100, height: 100 },
    references: [{ value: null, data: blank }],
    referenceFrames: [{ at, value: null }],
    traced: true,
  }, { mode: 'candidate', focused: true, cold: 0, paced: ['MMMM1'], burst: ['MMMM2'] })
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: 'ERR_ASSERTION' });
  const prefix = 'Missing evidence for candidate/true/MMMM1: ';
  const message = (failure as Error).message;
  expect(message.startsWith(prefix)).toBe(true);
  expect(JSON.parse(message.slice(prefix.length))).toMatchObject({
    stalls: expect.arrayContaining([stall]),
    frames: [{ at, value: null, winner: { value: null, score: 0 }, runnerUp: null, ties: [] }],
  });
});
