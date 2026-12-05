// A document's drafts in reading mode: the open draft's date in the reading bar opens the list of drafts,
// newest first; an earlier draft opens on its own and is marked so under its name. Checked in both themes and both sizes.
import { launchChrome } from './chrome.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const results = []; const say = (id, ok, note = '') => { results.push([id, ok]); console.log(ok ? 'PASS' : 'FAIL', id, note); };
const browser = await launchChrome();
const SHOTS = process.env.SHOTS || '';
/** the reading bar and the drafts list stay inside the document pane, and nothing in the bar wraps */
const fits = (page) => page.evaluate(() => {
  const pane = document.querySelector('.docpanel').getBoundingClientRect(); const inside = (el) => { if (!el) return true; const r = el.getBoundingClientRect(); return r.left >= pane.left - 1 && r.right <= pane.right + 1 && r.top >= 0; };
  return inside(document.querySelector('.docnav')) && inside(document.querySelector('.dl')) && document.querySelector('#doc-drafts').getBoundingClientRect().height <= 31;
});

for (const [scheme, w, h] of [['dark', 1280, 736], ['light', 1280, 736], ['dark', 1024, 640], ['light', 1024, 640]]) {
  const tag = `${scheme}-${w}`;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme }); const page = await ctx.newPage(); page.errors = []; page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL); await page.waitForSelector('#fr-new');
  await page.click('#fr-new'); await page.fill('#nd-name', 'Proseware'); await page.click('#nd-paste'); await page.fill('#nd-path', 'reports'); await page.press('#nd-path', 'Enter'); await page.waitForSelector('.ndrow'); await page.click('#nd-create');
  await page.waitForFunction(() => Object.values(store.get().findings).length === 3, null, { timeout: 60000 });
  const id = await page.evaluate(() => Object.keys(store.get().deals)[0]);
  await page.goto(URL + '#deal-' + id); await page.waitForSelector('.flagrow');
  await page.locator('.flagrow:has-text("Lock-up ratio")').click(); await page.waitForSelector('.opening .ref .rb');

  // 1 the newest draft open: its date in the bar, no earlier-draft mark
  await page.locator('.opening .ref .rb').first().click(); await page.waitForSelector('#doc-drafts', { timeout: 8000 });
  const bar = await page.evaluate(() => [document.querySelector('#doc-drafts').textContent, document.querySelector('#doc-drafts').title, !!document.querySelector('.docnav .docname small')]);
  say(`${tag}:newest-shows-its-date`, bar[0] === 'Apr 15' && bar[1] === '3 drafts' && !bar[2], JSON.stringify(bar));
  // a document in no family has no control
  await page.click('#doc-next'); await page.waitForFunction(() => /Term sheet/.test(document.querySelector('.docnav .docname').textContent)); await page.waitForTimeout(300);
  say(`${tag}:no-control-without-drafts`, !(await page.$('#doc-drafts')));
  await page.click('#doc-prev'); await page.waitForSelector('#doc-drafts');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/A-newest-${tag}.png` });

  // 2 the list: newest first, the open one marked, inside the pane
  await page.click('#doc-drafts'); await page.waitForSelector('.dl');
  const rows = await page.evaluate(() => [...document.querySelectorAll('.dl .dm-r')].map((r) => [r.querySelector('.dt').textContent, r.querySelector('.nw').textContent, r.getAttribute('aria-checked')]));
  say(`${tag}:list-newest-first`, JSON.stringify(rows) === JSON.stringify([['Apr 15, 2026', 'Newest', 'true'], ['Mar 20, 2026', '', 'false'], ['Mar 1, 2026', '', 'false']]), JSON.stringify(rows));
  say(`${tag}:list-fits`, await fits(page));
  say(`${tag}:focus-in-list`, await page.evaluate(() => !!document.activeElement?.closest('.dl')));
  if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/B-list-${tag}.png` }); }
  await page.keyboard.press('Escape'); await page.waitForTimeout(150);
  say(`${tag}:escape-closes`, !(await page.$('.dl')));

  // 3 an earlier draft: opens on its own at its first page, marked under its name, the newest named in the tooltip
  await page.click('#doc-drafts'); await page.waitForSelector('.dl'); await page.locator('.dl .dm-r').nth(2).click();
  await page.waitForSelector('.docnav .docname small', { timeout: 8000 }); await page.waitForFunction(() => /^p\. 1 of/.test(document.querySelector('.docnav .loc').textContent), null, { timeout: 8000 }).catch(() => {});
  const early = await page.evaluate(() => [document.querySelector('.docnav .docname small').textContent, document.querySelector('.docnav .docname small').title, document.querySelector('#doc-drafts').textContent, document.querySelector('.docnav .loc').textContent, store.get().ui.docAside?.docId !== undefined]);
  // it is not a citation, so the bar gives its page of how many, never "Not cited"
  say(`${tag}:earlier-marked`, JSON.stringify(early.filter((_, i) => i !== 3)) === JSON.stringify(['Earlier draft', 'The newest is Apr 15, 2026', 'Mar 1', true]) && /^p\. 1 of \d+$/.test(early[3]) && !(await page.$('.docnav .cnt.off')), JSON.stringify(early));
  say(`${tag}:earlier-fits`, await fits(page));
  if (SHOTS) { await page.waitForSelector('.docpanel .page:not(.ph-page)'); await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/C-earlier-${tag}.png` }); }
  // and back to the newest from the list: the cited page again
  await page.click('#doc-drafts'); await page.locator('.dl .dm-r').first().click(); await page.waitForFunction(() => !document.querySelector('.docnav .docname small'));
  say(`${tag}:back-to-newest-at-its-citation`, await page.evaluate(() => document.querySelector('.docnav .loc').textContent === 'p. 142' && store.get().ui.docAside === null));
  say(`${tag}:no-page-errors`, page.errors.length === 0, JSON.stringify(page.errors));
  await ctx.close();
}
await browser.close();
const failed = results.filter(([, ok]) => !ok).length; console.log(`\n${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
