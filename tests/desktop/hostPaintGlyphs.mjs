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
    return { value, data: frame.data, at: frame.at };
  });
  const referenceFrames = references.map(({ value, at }) => ({ value, at }));
  return { clip, references, referenceFrames, traced: true };
}

async function withGlyphScores(page, screenshots, { clip, references, traced = false }, summarize) {
  const glyphs = await page.evaluateHandle(async ({ screenshots, clip, references, traced }) => {
    const load = async (data, format) => {
      const image = new Image();
      image.src = `data:image/${format};base64,${data}`;
      await image.decode();
      return image;
    };
    const first = await load(screenshots[0]?.data ?? references[0].data, 'jpeg');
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
    async function* scoreFrames() {
      for (const { at, data } of screenshots) {
        const pixels = await decode(data, false);
        yield { at, score: (template) => distance(pixels, template.pixels) };
      }
    }
    return { templates, scoreFrames };
  }, { screenshots, clip, references, traced });
  try {
    return await glyphs.evaluate(summarize, references);
  } finally {
    await glyphs.dispose();
  }
}

export async function identifyGlyphs(page, screenshots, reference) {
  if (!screenshots.length) return [];
  return withGlyphScores(page, screenshots, reference, async ({ templates, scoreFrames }) => {
    const frames = [];
    for await (const { at, score } of scoreFrames()) {
      const best = templates.reduce((best, template) => {
        const candidate = score(template);
        return candidate < best.score ? { value: template.value, score: candidate } : best;
      }, { value: null, score: Infinity });
      if (best.value !== null) frames.push({ at, value: best.value });
    }
    return frames;
  });
}

// #1739: Rank the same scores on failure, preserving the original reference order for equal scores.
export async function rankGlyphs(page, screenshots, reference) {
  return withGlyphScores(page, screenshots, reference, async ({ templates, scoreFrames }, references) => {
    const frames = [];
    for await (const { at, score } of scoreFrames()) {
      const scores = templates.map((template) => ({ value: template.value, score: score(template) }));
      scores.sort((first, second) => first.score - second.score);
      const [winner, runnerUp = null] = scores;
      const ties = scores.filter(({ score }) => score === winner.score).map(({ value }) => value);
      frames.push({ at, value: winner.value, winner, runnerUp, ties: ties.length > 1 ? ties : [] });
    }
    return {
      frames,
      references: templates.map(({ pixels }, index) => ({ ...references[index], pixels: Array.from(pixels) })),
    };
  });
}
