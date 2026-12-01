// A source page's text can be selected and copied, and a cited quote is marked on the page only when it occurs in the
// page's text exactly once (and only on the page the citation names).
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { textPdf } from './textpdf.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const results = []; const say = (id, ok, note = '') => { results.push([id, ok]); console.log(ok ? 'PASS' : 'FAIL', id, String(note).slice(0, 240)); };
const browser = await launchChrome();
openOnFindings(browser);
const WITH_TEXT = textPdf([['Cash sweep of fifty percent applies.', 'Pay in full. Pay in full.'], ['Cash sweep of fifty percent applies.']]);
const NO_TEXT = textPdf([[]]);

/** Opens a finding's first source on page 1 of the PDF, citing `quote`. */
async function open({ bytes = WITH_TEXT, quote, size = [1280, 736], colorScheme = 'light' }) {
  const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] }, colorScheme });
  const page = await ctx.newPage(); page.errors = []; page.on('pageerror', (e) => page.errors.push(String(e)));
  await page.route('**/source.pdf*', (route) => route.fulfill({ body: bytes, contentType: 'application/pdf' }));
  await page.goto(URL); await page.waitForSelector('#fr-new');
  await page.click('#fr-new'); await page.fill('#nd-name', 'Proseware'); await page.click('#nd-paste'); await page.fill('#nd-path', 'reports'); await page.press('#nd-path', 'Enter');
  await page.click('#nd-create'); await page.waitForSelector('#nd-create', { state: 'detached' }); await page.waitForSelector('.dtabs');
  await page.waitForFunction(() => document.querySelectorAll('.flagrow').length === 3, null, { timeout: 30000 });
  const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
  const fid = await page.evaluate((d) => Object.values(store.get().findings).find((x) => x.dealId === d && x.sources.length > 0).id, id);
  await page.evaluate(([f, q]) => {
    const state = store.get(); const finding = state.findings[f];
    const sources = finding.sources.map((source) => ({ ...source, loc: 'p. 1', quote: q }));
    window.__pdf = Object.fromEntries(sources.map((source) => [source.doc, { url: 'source.pdf' }]));
    store.set({ ...state, findings: { ...state.findings, [f]: { ...finding, sources } } });
  }, [fid, quote]);
  await page.goto(URL + `#finding-${id}-${fid}`); await page.waitForSelector('.opening');
  await page.click('.opening .ref .rb'); await page.waitForSelector('.docpanel');
  await page.waitForSelector('.docbody .page.pdf.ready', { timeout: 20000 });
  return { ctx, page };
}
const marked = (page) => page.evaluate(() => [...(CSS.highlights.get('quote') ?? [])].map((range) => range.toString()));
const layerReady = (page) => page.waitForFunction(() => document.querySelectorAll('.docbody .textLayer span').length > 0, null, { timeout: 8000 });

{
  const { ctx, page } = await open({ quote: 'Cash sweep of fifty percent' });
  await layerReady(page);
  await page.waitForTimeout(300);
  say('a quote that occurs once is marked', JSON.stringify(await marked(page)) === JSON.stringify(['Cash sweep of fifty percent']), await marked(page));
  const copied = await page.evaluate(() => {
    const selection = getSelection(); selection.selectAllChildren(document.querySelector('.docbody .textLayer')); return selection.toString();
  });
  say('the page text can be selected and copied', copied.includes('Cash sweep of fifty percent applies.') && copied.includes('Pay in full'), copied);
  const aligned = await page.evaluate(() => {
    const canvas = document.querySelector('.docbody .page.pdf canvas').getBoundingClientRect();
    const span = [...document.querySelectorAll('.docbody .textLayer span')].find((x) => /Cash sweep/.test(x.textContent)).getBoundingClientRect();
    return { canvasTop: canvas.top, canvasLeft: canvas.left, canvasWidth: canvas.width, spanTop: span.top, spanLeft: span.left, spanWidth: span.width };
  });
  // Helvetica 14 at (72, 700) on a 612 x 792 page: the line starts 72/612 of the way across and 92/792 down
  const sx = aligned.canvasWidth / 612;
  say('the text layer lies over the same place as the picture',
    Math.abs(aligned.spanLeft - (aligned.canvasLeft + 72 * sx)) < 3 && Math.abs(aligned.spanTop - (aligned.canvasTop + 78 * sx)) < 8, JSON.stringify(aligned));
  say('no page error', page.errors.length === 0, page.errors.join(' | '));
  await page.keyboard.press('PageDown'); await page.waitForFunction(() => document.querySelector('.docbody .page.pdf.ready .pg')?.textContent === 'Page 2', null, { timeout: 8000 });
  await page.waitForTimeout(300);
  say('the quote is not marked on a page the citation does not name', (await marked(page)).length === 0, await marked(page));
  await ctx.close();
}
{
  const { ctx, page } = await open({ quote: 'Pay in full' });
  await layerReady(page); await page.waitForTimeout(300);
  say('a quote that occurs twice is not marked', (await marked(page)).length === 0, await marked(page));
  await ctx.close();
}
{
  const { ctx, page } = await open({ quote: 'No such passage' });
  await layerReady(page); await page.waitForTimeout(300);
  say('a quote that is not on the page is not marked', (await marked(page)).length === 0, await marked(page));
  await ctx.close();
}
{
  const { ctx, page } = await open({ bytes: NO_TEXT, quote: 'Cash sweep' });
  await page.waitForTimeout(500);
  say('a page with no text still shows, unmarked, without an error',
    (await marked(page)).length === 0 && page.errors.length === 0 && await page.locator('.docbody .page.pdf.ready').count() === 1, page.errors.join(' | '));
  await ctx.close();
}
await browser.close();
const failed = results.filter(([, ok]) => !ok).length; console.log(`\n${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
