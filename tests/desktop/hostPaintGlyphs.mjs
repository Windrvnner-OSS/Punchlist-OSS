import assert from 'node:assert/strict';
import { nextPaint } from './hostPaintClock.mjs';
import { startTrace } from './hostPaintTrace.mjs';

export async function watchGlyphs(page, selector) {
  await page.evaluate((selector) => {
    let previous;
    const observe = () => {
      const text = document.querySelector(selector)?.textContent;
      if (!text || previous === text) return;
      previous = text;
      performance.mark(`view:dom:${text}`);
    };
    new MutationObserver(observe).observe(document.body, { subtree: true, childList: true, characterData: true });
    // Diagnostic: renderer main-thread stalls, as marks in the same trace clock.
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        performance.mark(`view:long:${Math.round(entry.duration)}:${Math.random().toString(36).slice(2, 6)}`, { startTime: entry.startTime });
      }
    }).observe({ entryTypes: ['longtask'] });
    let lastFrame = performance.now();
    const tick = (now) => {
      if (now - lastFrame > 60) performance.mark(`view:gap:${Math.round(now - lastFrame)}:${Math.random().toString(36).slice(2, 6)}`);
      lastFrame = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, selector);
}

async function glyphClip(cell) {
  const { x, y, width, height } = await cell.boundingBox();
  return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(width), height: Math.ceil(height) };
}

// #1739: Compare the cold row with visible and blank references at the same geometry.
export async function coldGlyphReference(page, cell, text) {
  const clip = await glyphClip(cell);
  const color = await cell.evaluate((node) => node.style.color);
  const image = async () => (await page.screenshot({ clip, scale: 'css' })).toString('base64');
  const visible = await image();
  let blank;
  try {
    await cell.evaluate((node) => { node.style.color = 'transparent'; });
    blank = await image();
  } finally {
    await cell.evaluate((node, color) => { node.style.color = color; }, color);
  }
  assert.ok(visible !== blank, `The compositor did not display the glyphs for ${text}.`);
  return { clip, references: [{ value: null, data: blank }, { value: text, data: visible }] };
}

// #1739: Chromium trace screenshots are downsampled and compressed. Calibrate warmed text in that same codec.
export async function tracedGlyphReferences(page, selector, values) {
  const cell = page.locator(selector);
  const original = await cell.evaluate((node) => ({ text: node.firstChild.data, color: node.style.color }));
  const clip = await glyphClip(cell);
  const labels = [null, ...values];
  const finish = await startTrace(page);
  let trace;
  try {
    for (const value of labels) {
      await cell.evaluate((node, { value, original }) => {
        performance.mark(`view:reference:${value}`);
        node.style.color = value === null ? 'transparent' : original.color;
        node.firstChild.data = value ?? original.text;
      }, { value, original });
      await nextPaint(page);
      await page.screenshot();
    }
  } finally {
    trace = await finish();
    await cell.evaluate((node, { text, color }) => {
      node.firstChild.data = text;
      node.style.color = color;
    }, original);
  }
  const references = labels.map((value, index) => {
    const start = trace.marks[`view:reference:${value}`];
    const end = index + 1 === labels.length ? Infinity : trace.marks[`view:reference:${labels[index + 1]}`];
    const frame = trace.screenshots.findLast(({ at }) => at >= start && at < end);
    assert.ok(frame, `Missing a reference compositor frame for ${value}.`);
    return { value, data: frame.data };
  });
  return { clip, references, traced: true };
}

export async function identifyGlyphs(page, screenshots, { clip, references, traced = false }) {
  return page.evaluate(async ({ screenshots, clip, references, traced }) => {
    if (!screenshots.length) return [];
    const load = async (data, format) => {
      const image = new Image();
      image.src = `data:image/${format};base64,${data}`;
      await image.decode();
      return image;
    };
    const first = await load(screenshots[0].data, 'jpeg');
    const scaleX = first.width / innerWidth;
    const scaleY = first.height / innerHeight;
    const left = Math.round(clip.x * scaleX);
    const top = Math.round(clip.y * scaleY);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round((clip.x + clip.width) * scaleX) - left;
    canvas.height = Math.round((clip.y + clip.height) * scaleY) - top;
    const { width, height } = canvas;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    const decode = async (data, cropped) => {
      const image = await load(data, cropped ? 'png' : 'jpeg');
      if (cropped) context.drawImage(image, 0, 0, width, height);
      else context.drawImage(image, left, top, width, height, 0, 0, width, height);
      return context.getImageData(0, 0, width, height).data;
    };
    const distance = (left, right) => {
      let result = 0;
      for (let index = 0; index < left.length; index += 4) result += (left[index] - right[index]) ** 2;
      return result;
    };
    const templates = await Promise.all(references.map(async ({ value, data }) => ({
      value, pixels: await decode(data, !traced),
    })));
    const frames = [];
    for (const { at, data } of screenshots) {
      const pixels = await decode(data, false);
      const ranked = templates.map((template) => ({ value: template.value, score: distance(pixels, template.pixels) }))
        .sort((a, b) => a.score - b.score);
      const best = ranked[0];
      frames.push({ at, value: best.value, score: Math.round(best.score), second: ranked[1]?.value, secondScore: Math.round(ranked[1]?.score ?? 0) });
    }
    return frames;
  }, { screenshots, clip, references, traced });
}
