// Reading mode opened again: a citation clicked again, or a document opened on its own again, returns to its cited
// page and the top of it, a spreadsheet opened again keeps its highlighted cell in view (#1669), and the bar opens
// in the same place every time (#669).
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { bar, layoutSettled, openReading, ready, sheetPosition } from './readingPage.mjs';
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, String(note).slice(0, 240));
};
const browser = await launchChrome();
openOnFindings(browser);
const reading = (options) => openReading(browser, options);

// a citation clicked again opens its cited page again, wherever the reader went since
{ const { ctx, page } = await reading();
  const cited = await bar(page);
  const n = +/p\. (\d+)/.exec(cited.loc)[1];
  await page.keyboard.press('PageDown');
  await ready(page, n + 1);
  await page.click('.opening .ref .rb');
  await ready(page, n).catch(() => {});
  const again = await bar(page);
  say('a-citation-clicked-again-returns-to-its-cited-page',
    again.loc === cited.loc && again.cnt === cited.cnt, JSON.stringify({ cited, again }));
  await page.evaluate(() => { document.querySelector('.docbody').scrollTop = 300; });
  await page.click('.opening .ref .rb');
  await page.waitForFunction(() => document.querySelector('.docbody').scrollTop === 0, null, { timeout: 5000 })
    .catch(() => {});
  const top = await page.evaluate(() => document.querySelector('.docbody').scrollTop);
  say('a-citation-clicked-again-returns-to-the-top-of-its-page', top === 0, String(top));
  await ctx.close(); }

// the same for a document opened on its own, and a spreadsheet keeps its highlighted cell in view
{ const { ctx, page, id } = await reading();
  const openOwn = () => page.evaluate(() => {
    const pdf = Object.values(store.get().findings).flatMap((f) => f.sources).find((x) => /\.pdf$/i.test(x.doc));
    store.ui({ docAside: { doc: pdf.doc, docId: pdf.docId, loc: 'p. 41', from: 'test' } });
  });
  await openOwn();
  await ready(page, 41);
  await page.keyboard.press('PageDown');
  await ready(page, 42);
  await openOwn();
  await ready(page, 41).catch(() => {});
  const again = await bar(page);
  say('a-document-opened-on-its-own-is-back-at-its-cited-page-when-opened-again',
    again.loc === 'p. 41' && again.cnt !== 'Not cited', JSON.stringify(again));
  await page.evaluate((dealId) => {
    const sheet = Object.values(store.get().findings).filter((finding) => finding.dealId === dealId)
      .flatMap((finding) => finding.sources).find((ref) => ref.doc === 'Financial model.xlsx');
    window.__openSheet = () => store.ui({ docAside: { ...sheet, from: 'test' } });
    window.__openSheet();
  }, id);
  await page.waitForSelector('.docbody .sheet', { timeout: 8000 });
  const first = await sheetPosition(page);
  await page.evaluate(() => window.__openSheet());
  await page.waitForTimeout(300);
  const second = await sheetPosition(page);
  say('a-spreadsheet-opened-again-keeps-its-cell-in-view',
    first.visible && second.visible && second.top === first.top, JSON.stringify({ first, second }));
  await ctx.close(); }


// the bar opens in the same place every time reading mode opens after the app starts (#669)
{ const { ctx, page } = await reading();
  const closeAt = [];
  for (let opening = 0; opening < 10; opening++) {
    await layoutSettled(page);
    closeAt.push(await page.evaluate(() => {
      return Math.round(document.querySelector('#doc-close').getBoundingClientRect().left);
    }));
    await page.reload();
    await page.waitForSelector('.opening');
    await page.evaluate(() => { window.__pdf = { '*': { url: 'long.pdf' } }; });
    await page.click('.opening .ref .rb');
    await page.waitForSelector('.docbody .page.pdf.ready', { timeout: 20000 });
  }
  say('the-bar-opens-in-the-same-place-every-time', new Set(closeAt).size === 1, JSON.stringify(closeAt));
  await ctx.close(); }

await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
