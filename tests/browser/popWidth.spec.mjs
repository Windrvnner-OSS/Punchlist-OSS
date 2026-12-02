// A source popover is 360px wide with one look (design.md, Source popovers) and sits inside the window, on every
// screen that shows one: the finding opened from the Findings list, a deal conversation answer, a question's Q&A draft
// and a question's conversation, in light and dark at both window sizes. The `.chat` rules had made it 320px with
// its own radius and padding. SHOTS=<dir> also saves a picture of each.
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, note);
};
const browser = await launchChrome();
openOnFindings(browser);
const SHOTS = process.env.SHOTS || '';

async function newDeal(page) {
  await page.goto(URL);
  await page.waitForSelector('#fr-new');
  await page.click('#fr-new');
  await page.fill('#nd-name', 'Proseware');
  await page.click('#nd-paste');
  await page.fill('#nd-path', 'reports');
  await page.press('#nd-path', 'Enter');
  await page.waitForSelector('.ndrow');
  await page.click('#nd-create');
  await page.waitForFunction(() => document.querySelectorAll('.flagrow').length === 3, null, { timeout: 30000 });
  return page.evaluate(() => Object.keys(store.get().deals)[0]);
}

/** Hover the cited phrase and say what the popover is: width, look and whether it is inside the window. */
async function checkPop(page, name, popSelector, phraseSelector) {
  await page.hover(phraseSelector);
  await page.waitForSelector(popSelector, { state: 'visible' });
  await page.waitForTimeout(350);
  const seen = await page.evaluate((selector) => {
    const pop = document.querySelector(selector);
    const box = pop.getBoundingClientRect();
    const style = getComputedStyle(pop);
    return {
      width: Math.round(box.width),
      look: `${style.borderTopLeftRadius} ${style.paddingTop} ${style.rowGap}`,
      inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
    };
  }, popSelector);
  say(`${name}-popover-is-360px-wide`, seen.width === 360, `${seen.width}px`);
  say(`${name}-popover-has-the-base-look`, seen.look === '12px 10px 4px', seen.look);
  say(`${name}-popover-is-inside-the-window`, seen.inside);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/popwidth-${name}.png` });
  await page.mouse.move(2, 2);
  await page.waitForTimeout(150);
}

for (const [width, height] of [[1280, 736], [1024, 640]]) {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    const dealId = await newDeal(page);
    const name = (screen) => `${scheme}-${width}x${height}-${screen}`;
    await page.click('.flagrow');
    await page.waitForSelector('.opening .ref .rb');
    await checkPop(page, name('finding'), '.opening .ref .pop', '.opening .ref .rb');
    await page.goto(`${URL}#chat-${dealId}`);
    await page.waitForSelector('#pask');
    await page.fill('#pask', 'What are the three biggest issues?');
    await page.press('#pask', 'Enter');
    await page.waitForSelector('.msgs .ai:not(.pending):not(.failed)', { timeout: 8000 });
    await checkPop(page, name('deal-conversation'), '.msgs .ai .ref .pop', '.msgs .ai .ref .rb');
    await page.goto(`${URL}#qa-${dealId}`);
    await page.waitForSelector('#qa-add');
    await page.click('#qa-add');
    const question = page.locator('.det:not([inert]) textarea.qtext');
    await question.fill('What lock-up test does the facility draft set?');
    await question.press('Tab');
    await page.click('#q-draft');
    await page.waitForSelector('.qpanel .draft .ref .rb');
    await checkPop(page, name('qa-draft'), '.qpanel .draft .ref .pop', '.qpanel .draft .ref .rb');
    await page.click('#q-discuss');
    await page.waitForSelector('.chat .ref .rb');
    await checkPop(page, name('question-conversation'), '.chat .ref .pop', '.chat .ref .rb');
    say(name('no-page-errors'), page.errors.length === 0, page.errors.join('; '));
    await ctx.close();
  }
}
await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
