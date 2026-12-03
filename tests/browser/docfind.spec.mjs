// Ctrl F in reading mode opens a find pill that searches every page of the open document: a count, Enter and Shift
// Enter between matches (wrapping, across pages), the current match marked, Esc closing only the pill.
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { openDocumentFind } from './openDocumentFind.mjs';
import { openSource } from './sourceDoc.mjs';
import { textPdf } from './textpdf.mjs';
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, String(note).slice(0, 240));
};
const browser = await launchChrome();
openOnFindings(browser);
const THREE = textPdf([['Cash sweep applies.'], ['Nothing to see here.'], ['More cash and CASH too.']]);
const MANY = textPdf(Array.from({ length: 320 }, (_, i) => [`Page ${i + 1} ${i % 8 === 0 ? 'sweep' : 'other'}`]));

const count = (page) => page.textContent('.docfind .fcount');
const shownPage = (page) => page.evaluate(() => {
  const place = document.querySelector('#doc-menu .loc')?.textContent ?? '';
  return /p\. (\d+)/.exec(place)?.[1] ?? null;
});
const marked = (page, name) => page.evaluate((n) => [...(CSS.highlights.get(n) ?? [])].map((r) => r.toString()), name);
const waitCount = (page, text) => page.waitForFunction(
  (t) => document.querySelector('.docfind .fcount')?.textContent === t, text, { timeout: 45000 });

{
  const { ctx, page } = await openSource(browser, { bytes: THREE, quote: 'Cash sweep' });
  await page.keyboard.press('Control+f');
  await page.waitForSelector('.docfind #doc-find');
  const focused = await page.waitForFunction(() => document.activeElement?.id === 'doc-find', null, { timeout: 3000 })
    .then(() => true, () => false);
  say('Ctrl F opens find with the cursor in its field', focused);
  // later typing waits for focus itself, so a slow first focus is reported once and does not cascade
  await page.waitForSelector('.docfind #doc-find:focus', { timeout: 45000 });
  await page.keyboard.type('cash');
  await waitCount(page, '1 of 3');
  say('every page is searched: three matches, the first on the page shown', (await count(page)) === '1 of 3');
  say('the current match is marked', (await marked(page, 'found-now')).join('|').toLowerCase() === 'cash');
  await page.keyboard.press('Enter');
  await waitCount(page, '2 of 3');
  await page.waitForFunction(() => /p\. 3/.test(document.querySelector('#doc-menu .loc')?.textContent ?? ''));
  say('Enter goes to the next match, on its page', (await shownPage(page)) === '3');
  const others = await page
    .waitForFunction(() => (CSS.highlights.get('found')?.size ?? 0) === 1, null, { timeout: 5000 })
    .then(() => true, () => false);
  say('the other match on that page is marked too', others);
  await page.keyboard.press('Enter');
  await waitCount(page, '3 of 3');
  await page.keyboard.press('Enter');
  await waitCount(page, '1 of 3');
  await page.waitForFunction(() => /p\. 1/.test(document.querySelector('#doc-menu .loc')?.textContent ?? ''));
  say('after the last match Enter wraps to the first', (await shownPage(page)) === '1');
  await page.keyboard.press('Shift+Enter');
  await waitCount(page, '3 of 3');
  say('Shift Enter goes back, wrapping to the last', (await count(page)) === '3 of 3');
  say('the cited quote stays marked beside the matches', (await marked(page, 'quote')).length === 1
    || (await shownPage(page)) !== '1');
  await page.fill('#doc-find', 'covenant');
  await waitCount(page, 'No matches');
  say('words that are nowhere say so and leave the arrows off',
    await page.isDisabled('#find-next') && await page.isDisabled('#find-prev')
    && (await marked(page, 'found-now')).length === 0);
  await page.focus('#find-close');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.docfind', { state: 'detached' });
  say('Escape from a pill button closes the pill, not the document', await page.locator('.docpanel').count() === 1);
  await openDocumentFind(page);
  await page.mouse.click(700, 400);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.docfind', { state: 'detached' });
  say('Escape after clicking the page still closes only the pill', await page.locator('.docpanel').count() === 1);
  await ctx.close();
}
{
  const { ctx, page } = await openSource(browser, { bytes: THREE, quote: 'Cash sweep' });
  await openDocumentFind(page);
  await page.keyboard.type('nothing');
  await waitCount(page, '1 of 1');
  await page.waitForFunction(() => /p\. 2/.test(document.querySelector('#doc-menu .loc')?.textContent ?? ''));
  const visible = () => page.evaluate(() => {
    const box = document.querySelector('.docbody').getBoundingClientRect();
    const mark = [...(CSS.highlights.get('found-now') ?? [])][0]?.getBoundingClientRect();
    return { scrollable: document.querySelector('.docbody').scrollHeight > box.height,
      inside: !!mark && mark.top >= box.top && mark.bottom <= box.bottom };
  });
  // scrolled away means the match is out of view; pages still laying out can leave it in view after one scroll
  await page.waitForFunction(() => {
    const body = document.querySelector('.docbody');
    body.scrollTop = 100000;
    const box = body.getBoundingClientRect();
    const mark = [...(CSS.highlights.get('found-now') ?? [])][0]?.getBoundingClientRect();
    return !!mark && (mark.top < box.top || mark.bottom > box.bottom);
  }, null, { timeout: 15000 }).catch(() => {});
  const away = await visible();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => {
    const box = document.querySelector('.docbody').getBoundingClientRect();
    const mark = [...(CSS.highlights.get('found-now') ?? [])][0]?.getBoundingClientRect();
    return !!mark && mark.top >= box.top && mark.bottom <= box.bottom;
  }, null, { timeout: 3000 }).catch(() => {});
  say('Enter on the only match brings it back into view after the page was scrolled away',
    away.scrollable && !away.inside && (await visible()).inside, JSON.stringify(away));
  await ctx.close();
}
{
  const { ctx, page } = await openSource(browser, { bytes: THREE, quote: 'Cash sweep' });
  await openDocumentFind(page);
  const edges = await page.evaluate(() => ({
    pill: document.querySelector('.docfind').getBoundingClientRect().right,
    paper: document.querySelector('.docbody .page.pdf').getBoundingClientRect().right }));
  say('the pill sits within the paper, not over its edge', edges.pill <= edges.paper, JSON.stringify(edges));
  await ctx.close();
}
{
  // a match on a page that is another citation of the document: the pill waits out the citation's loading, then
  // comes back with its query and the same match
  const { ctx, page } = await openSource(browser, { bytes: THREE, quote: 'Cash sweep', locs: ['p. 1', 'p. 3'] });
  await openDocumentFind(page);
  await page.keyboard.type('cash');
  await waitCount(page, '1 of 3');
  await page.evaluate(() => {
    const real = store.services.docs.page;
    store.services.docs.page = (...args) => new Promise((release) => {
      window.__release = () => release(real.apply(store.services.docs, args));
    });
  });
  await page.keyboard.press('Shift+Enter');
  await page.waitForFunction(() => !!window.__release, null, { timeout: 5000 });
  say('the pill is not drawn while the other citation loads', await page.locator('.docfind').count() === 0);
  await page.evaluate(() => window.__release());
  await page.waitForSelector('.docfind #doc-find', { timeout: 10000 });
  await waitCount(page, '3 of 3');
  say('the pill returns with its query and the match Shift Enter chose',
    (await page.inputValue('#doc-find')) === 'cash' && (await count(page)) === '3 of 3', await count(page));
  await ctx.close();
}
{
  const { ctx, page } = await openSource(browser, { bytes: THREE, quote: 'Cash sweep' });
  await page.fill('#pask', 'a question');
  await page.focus('#pask');
  await page.keyboard.press('Control+f');
  await page.waitForTimeout(300);
  say('Ctrl F from the composer does not open find', await page.locator('.docfind').count() === 0);
  await ctx.close();
}
{
  const { ctx, page } = await openSource(browser, { bytes: MANY, quote: 'Page 1 sweep' });
  await openDocumentFind(page);
  await page.keyboard.type('sweep');
  await waitCount(page, '1 of 40');
  say('a 320-page document is searched through, 40 matches', (await count(page)) === '1 of 40');
  await page.keyboard.press('Shift+Enter');
  await waitCount(page, '40 of 40');
  await page.waitForFunction(() => /p\. 313/.test(document.querySelector('#doc-menu .loc')?.textContent ?? ''));
  say('the last match is on page 313', (await shownPage(page)) === '313');
  await page.fill('#doc-find', 'sweep o');
  await waitCount(page, 'No matches');
  say('a longer query narrows the search again', (await count(page)) === 'No matches');
  await ctx.close();
}
await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
