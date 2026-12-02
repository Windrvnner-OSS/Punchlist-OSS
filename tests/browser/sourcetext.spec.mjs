// A source page's text can be selected and copied, and a cited quote is marked on the page only when it occurs in the
// page's text exactly once (and only on the page the citation names).
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { openSource } from './sourceDoc.mjs';
import { textPdf } from './textpdf.mjs';
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, String(note).slice(0, 240));
};
const browser = await launchChrome();
openOnFindings(browser);
const SWEEP = 'Cash sweep of fifty percent applies.';
const WITH_TEXT = textPdf([[SWEEP, 'Pay in full. Pay in full.'], [SWEEP]]);
const TWO_LINES = textPdf([['Alpha beta', 'Gamma delta']]);
const NO_TEXT = textPdf([[]]);
const ROTATED = textPdf([[SWEEP, 'Pay in full. Pay in full.']], 90);

const open = ({ bytes = WITH_TEXT, quote }) => openSource(browser, { bytes, quote });
const marked = (page) => page.evaluate(() => [...(CSS.highlights.get('quote') ?? [])].map((r) => r.toString()));
const layerReady = (page) => page.waitForFunction(
  () => document.querySelectorAll('.docbody .textLayer span').length > 0, null, { timeout: 8000 });
const settle = (page) => page.waitForTimeout(300);

/** Where the "Cash sweep" line and the picture sit on the screen. */
const placement = (page) => page.evaluate(() => {
  const canvas = document.querySelector('.docbody .page.pdf canvas').getBoundingClientRect();
  const line = [...document.querySelectorAll('.docbody .textLayer span')]
    .find((x) => /Cash sweep/.test(x.textContent)).getBoundingClientRect();
  return { top: canvas.top, left: canvas.left, width: canvas.width, lineTop: line.top, lineLeft: line.left };
});

{
  const { ctx, page } = await open({ quote: 'Cash sweep of fifty percent' });
  await layerReady(page);
  await settle(page);
  const once = await marked(page);
  say('a quote that occurs once is marked', once.join('|') === 'Cash sweep of fifty percent', once);
  const copied = await page.evaluate(() => {
    const selection = getSelection();
    selection.selectAllChildren(document.querySelector('.docbody .textLayer'));
    return selection.toString();
  });
  say('the page text can be selected and copied', copied.includes(SWEEP) && copied.includes('Pay in full'), copied);
  const at = await placement(page);
  // the line is set at x = 72 and 78 down in a 612-wide page
  const scale = at.width / 612;
  say('the text layer lies over the same place as the picture',
    Math.abs(at.lineLeft - (at.left + 72 * scale)) < 3 && Math.abs(at.lineTop - (at.top + 78 * scale)) < 8,
    JSON.stringify(at));
  say('no page error', page.errors.length === 0, page.errors.join(' | '));
  await page.keyboard.press('PageDown');
  await page.waitForFunction(
    () => document.querySelector('.docbody .page.pdf.ready .pg')?.textContent === 'Page 2', null, { timeout: 8000 });
  await settle(page);
  say('the quote is not marked on a page the citation does not name', (await marked(page)).length === 0);
  await ctx.close();
}
for (const [name, quote] of [['occurs twice', 'Pay in full'], ['is not on the page', 'No such passage']]) {
  const { ctx, page } = await open({ quote });
  await layerReady(page);
  await settle(page);
  say(`a quote that ${name} is not marked`, (await marked(page)).length === 0, await marked(page));
  await ctx.close();
}
const BREAKS = [['joins two lines with no line break', 'betaGamma', 0], ['has the line break', 'beta\nGamma', 1]];
for (const [name, quote, count] of BREAKS) {
  const { ctx, page } = await open({ bytes: TWO_LINES, quote });
  await layerReady(page);
  await settle(page);
  const shown = await marked(page);
  say(`a quote that ${name} is ${count ? '' : 'not '}marked`, shown.length === count, shown);
  await ctx.close();
}
{
  const { ctx, page } = await open({ bytes: NO_TEXT, quote: 'Cash sweep' });
  await page.waitForTimeout(500);
  const shown = await page.locator('.docbody .page.pdf.ready').count();
  say('a page with no text still shows, unmarked, without an error',
    (await marked(page)).length === 0 && page.errors.length === 0 && shown === 1, page.errors.join(' | '));
  await ctx.close();
}
{
  const { ctx, page } = await open({ bytes: ROTATED, quote: 'Cash sweep of fifty percent' });
  await layerReady(page);
  await settle(page);
  const inside = await page.evaluate(() => {
    const canvas = document.querySelector('.docbody .page.pdf canvas').getBoundingClientRect();
    const box = document.querySelector('.docbody .textLayer').getBoundingClientRect();
    const [mark] = [...CSS.highlights.get('quote')];
    const word = mark.getBoundingClientRect();
    const within = (r) => r.left >= canvas.left - 2 && r.right <= canvas.right + 2
      && r.top >= canvas.top - 2 && r.bottom <= canvas.bottom + 2;
    return {
      sameShape: Math.abs(box.width / box.height - canvas.width / canvas.height) < 0.02,
      markWithin: within(word),
      // the text of a page turned a quarter runs down the page; it sits at the right, where the picture shows it
      markDown: word.height > word.width && word.left > canvas.left + canvas.width / 2,
    };
  });
  const ok = inside.sameShape && inside.markWithin && inside.markDown;
  say('a rotated page keeps its text layer and mark over the picture', ok, JSON.stringify(inside));
  await ctx.close();
}
await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
