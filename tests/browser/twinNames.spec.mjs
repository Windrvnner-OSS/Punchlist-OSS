// Delete Deal and Remove from My Deals say which of two same-named deals they mean, with the sidebar's line in
// brackets, in their dialogs and notices; a deal with a name of its own reads as before (#27).
// SHOTS=<folder> also saves each dialog and notice in dark and light at 1280x736 and 1024x640.
import { launchChrome } from './chrome.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const SHOTS = process.env.SHOTS;
const LONG = 'Northwind Capital Infrastructure Holdings Refinancing and Recapitalization';
const LONG_PARTY = 'Fabrikam Infrastructure Partners Fund IV (Lux) SCSp';
const SPACED_NAME = 'Project Cedar  Point';
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, note);
};
const browser = await launchChrome();

/** a window with two Kestrel deals, a long-named pair, and Coho on its own; returns the deals' ids by counterparty */
async function open(width = 1280, height = 736, scheme = 'dark') {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL);
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  const ids = await page.evaluate(async ([long, longParty, spacedName]) => {
    const make = [
      ['Kestrel', 'Adatum Renewable'], ['Kestrel', 'Wingtip'], [long, longParty], [long, 'Oak'], ['Coho', ''],
      [spacedName, ''], ['Lucérne Capital', 'Wíngtip'], ['LUCERNE CAPITAL', 'WINGTIP'],
      ['Lucerne  Capital', 'Oak Capital'],
    ];
    for (const [name, counterparty] of make) {
      await store.dispatch(store.commandNamed('CreateDeal'), { name, folders: [], counterparty }, { quiet: true });
    }
    return Object.fromEntries(Object.values(store.get().deals).map((d) => [d.counterparty || d.name, d.id]));
  }, [LONG, LONG_PARTY, SPACED_NAME]);
  return { ctx, page, ids };
}

async function shot(page, name) {
  if (!SHOTS) return;
  const { width, height } = page.viewportSize();
  const scheme = await page.evaluate(() => (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  await page.waitForTimeout(450);
  await page.screenshot({ path: `${SHOTS}/${name}-${scheme}-${width}x${height}.png` });
}

/** where no whole word of the name fits, it gives way at a letter, and the twin line's first word still shows */
const keepsTwin = (told, name, twin) => {
  const [, shownName, shownTwin] = told.shown.match(/^(.*?) \((.*)\) (?:deleted$|removed)/) ?? [];
  return !!shownName && name.startsWith(shownName.replace(/…$/, '')) && shownTwin.startsWith(twin.split(' ')[0]);
};
/** a part shown whole, or cut after a whole word of it */
const keptWords = (shown, full) =>
  shown === full || (shown.endsWith('…') && full.startsWith(`${shown.slice(0, -1)} `));
/**
 * A deal named "Name (Twin)" in a notice gives way at whole words, the name's first, and keeps "Project" and one more
 * word of the name and the first word of its twin line.
 */
const cutAtWords = (told, name, twin) => {
  const [, shownName, shownTwin] = told.shown.match(/^(.*?) \((.*)\) (?:deleted$|removed)/) ?? [];
  return !!shownName && keptWords(shownName, name) && keptWords(shownTwin, twin)
    && shownName.split(' ').length >= 2 && shownTwin.startsWith(twin.split(' ')[0]);
};
const text = (page, selector) => page.$eval(selector, (el) => el.textContent.replace(/\s+/g, ' ').trim());
/** clears the notices shown, so the next one read is the one an action puts up */
const clearNotices = (page) => page.evaluate(() => store.ui({ toasts: [] }));
/** a notice's words as read aloud, what shows of them, and whether its title shows whole */
const notice = async (page) => {
  await page.waitForSelector('#toast .ttext');
  return page.$eval('#toast .ttext', (el) => {
    const without = (selector) => {
      const copy = el.cloneNode(true);
      for (const part of copy.querySelectorAll(selector)) part.remove();
      return copy.textContent.replace(/\s+/g, ' ').trim();
    };
    const title = el.querySelector('.ttitle');
    const body = el.querySelector('.tbody');
    // the detail shows whole, cut after a word, or not at all (read aloud still): never a stub of letters
    const firstWord = () => {
      const range = document.createRange();
      range.setStart(body.firstChild, 0);
      range.setEnd(body.firstChild, body.textContent.indexOf(' '));
      return range.getBoundingClientRect().width;
    };
    const stub = body && !body.classList.contains('sr-only') && body.clientWidth < firstWord();
    return { said: without('[aria-hidden="true"]'), shown: without('.sr-only'), text: el.textContent, stub: !!stub,
      whole: !!title && title.scrollWidth <= title.clientWidth + 1
        && !title.querySelector('.tcut')?.textContent.endsWith('…') };
  });
};
/** the dialog's title fits inside it: it wraps, never runs past the edge */
const fits = (page) => page.$eval('.dddlg h2', (h) => h.scrollWidth <= h.clientWidth
  && h.getBoundingClientRect().right <= h.closest('.dddlg').getBoundingClientRect().right);

async function goTo(page, dealId) {
  await page.evaluate((id) => { location.hash = `overview-${id}`; }, dealId);
  await page.waitForSelector('.dtabs');
}

/** Remove from My Deals on the deal's own sidebar row: its confirm, its notice, and the notice's Undo */
async function removeFromMine(page, dealId, name) {
  await goTo(page, dealId);
  await clearNotices(page);
  const row = page.locator('.rail .drow', { has: page.locator(`a[href$="${dealId}"]`) });
  await row.hover();
  await row.locator('.dmore').click();
  await page.click('#deal-unlist');
  await page.waitForSelector('.uldlg h2');
  const asked = await text(page, '.uldlg h2');
  const fit = await fits(page);
  await shot(page, `${name}-remove-confirm`);
  await clearNotices(page);
  await page.click('#ul-go');
  const told = await notice(page);
  await shot(page, `${name}-remove-notice`);
  await page.click('#toast .tundo');
  await page.waitForFunction((id) => !!document.querySelector(`.rail a[href$="${id}"]`), dealId);
  return { asked, told, fit };
}

async function openDeleteDialog(page, dealId) {
  await goTo(page, dealId);
  await clearNotices(page);
  await page.click('#deal-more');
  await page.click('#deal-delete');
  await page.waitForSelector('#dd-name');
}

/** Delete Deal: both dialogs, typed with the name alone, and the notice once it is gone */
async function deleteDeal(page, dealId, name) {
  await openDeleteDialog(page, dealId);
  const first = await text(page, '.ddtext');
  const typedName = await page.evaluate((id) => store.get().deals[id].name, dealId);
  await page.fill('#dd-name', typedName);
  await shot(page, `${name}-delete-1`);
  await page.click('#dd-next');
  await page.waitForSelector('#dd-title');
  const second = await text(page, '#dd-title');
  const fit = await fits(page);
  await shot(page, `${name}-delete-2`);
  await clearNotices(page);
  await page.click('#dd-go');
  const told = await notice(page);
  await shot(page, `${name}-delete-notice`);
  return { first, second, told, fit };
}

async function checkExactName(page, dealId) {
  await openDeleteDialog(page, dealId);
  const names = await page.$$eval('.ddtext b', (elements) => elements.map((element) => ({
    name: element.textContent,
    whiteSpace: getComputedStyle(element).whiteSpace,
  })));
  say('Delete Deal preserves the stored spaces in both bold names',
    names.length === 2 && names.every(({ name, whiteSpace }) => name === SPACED_NAME && whiteSpace === 'pre-wrap'),
    JSON.stringify(names));

  await page.fill('#dd-name', 'Project Cedar Point');
  await page.press('#dd-name', 'Enter');
  say('Delete Deal rejects the single-spaced name',
    await page.locator('#dd-next').isDisabled() && await page.locator('#dd-go').count() === 0);
  await page.fill('#dd-name', SPACED_NAME);
  await page.click('#dd-next');
  await page.waitForSelector('#dd-go');
  say('Delete Deal enables Delete for Good after the exact name', await page.locator('#dd-go').isEnabled());
}

async function checkSidebarTwins(page, ids) {
  const rows = [ids['Wíngtip'], ids.WINGTIP, ids['Oak Capital']].map((id) =>
    page.locator(`.rail .drow:has(a[href$="${id}"])`));
  await Promise.all(rows.map((row) => row.waitFor()));
  const shown = await Promise.all(rows.map((row) => row.locator('.dtw').allTextContents()));
  say('Sidebar twins include the day for equivalent counterparties on the same day and keep inner spaces significant',
    shown[0].length === 1 && /\d{4}/.test(shown[0][0])
    && /\d{4}/.test(shown[1][0] ?? '') && shown[2].length === 0, JSON.stringify(shown));
}

async function checkWording() {
  const { ctx, page, ids } = await open();
  await checkSidebarTwins(page, ids);
  const removed = await removeFromMine(page, ids.Wingtip, 'twin');
  say('#27 Remove from My Deals names the twin, and its Undo brings it back',
    removed.asked === 'Remove Project Kestrel (Wingtip) from your deals?'
    && removed.told.said === 'Project Kestrel (Wingtip) removed · From your deals'
    && removed.told.whole && !removed.told.stub && removed.fit, JSON.stringify(removed));
  const gone = await deleteDeal(page, ids.Wingtip, 'twin');
  say('#27 Delete Deal names the twin in both dialogs and the notice; the name alone confirms it',
    gone.first === 'Project Kestrel (Wingtip) will be deleted with its findings and its Q&A.'
      + ' Type Project Kestrel to continue.'
    && gone.second === 'Delete Project Kestrel (Wingtip) for good?'
    && gone.told.said === 'Project Kestrel (Wingtip) deleted' && gone.told.whole && gone.fit, JSON.stringify(gone));
  const longOut = await removeFromMine(page, ids[LONG_PARTY], 'long');
  say('#27 beside Undo, a long name gives way, to a letter if need be; the twin line starts and "removed" stay',
    longOut.told.said === `Project ${LONG} (${LONG_PARTY}) removed · From your deals` && !longOut.told.stub
    && keepsTwin(longOut.told, `Project ${LONG}`, LONG_PARTY), JSON.stringify(longOut.told));
  const long = await deleteDeal(page, ids[LONG_PARTY], 'long');
  say('#27 a long name and counterparty wrap inside the dialog', long.fit
    && long.second === `Delete Project ${LONG} (${LONG_PARTY}) for good?`, JSON.stringify(long));
  say('#27 a long name, then its twin line, give way at whole words in the notice, never "deleted"',
    long.told.said === `Project ${LONG} (${LONG_PARTY}) deleted`
    && cutAtWords(long.told, `Project ${LONG}`, LONG_PARTY), JSON.stringify(long.told));
  const alone = await removeFromMine(page, ids['Project Coho'], 'single');
  say('#27 Remove names a deal with a name of its own as before', alone.asked === 'Remove Project Coho from your deals?'
    && alone.told.text === 'Project Coho removed from your deals' && alone.told.whole, JSON.stringify(alone));
  const single = await deleteDeal(page, ids['Project Coho'], 'single');
  say('#27 a deal with a name of its own reads as before', single.second === 'Delete Project Coho for good?'
    && single.told.text === 'Project Coho deleted' && single.told.whole
    && single.first.startsWith('Project Coho will be deleted')
    && !page.errors.length, JSON.stringify({ single, errors: page.errors }));
  await checkExactName(page, ids[SPACED_NAME]);
  await ctx.close();
}

/** the mock-ups: each dialog and notice in both themes at both sizes */
async function takeShots() {
  for (const [width, height] of [[1280, 736], [1024, 640]]) {
    for (const scheme of ['dark', 'light']) {
      const { ctx, page, ids } = await open(width, height, scheme);
      await removeFromMine(page, ids.Wingtip, 'twin');
      await removeFromMine(page, ids[LONG_PARTY], 'long');
      await deleteDeal(page, ids[LONG_PARTY], 'long');
      await deleteDeal(page, ids.Wingtip, 'twin');
      await ctx.close();
    }
  }
}

await checkWording();
if (SHOTS) await takeShots();
await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
