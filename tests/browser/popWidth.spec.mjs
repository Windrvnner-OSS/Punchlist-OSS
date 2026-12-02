// A source popover is 360px wide (design.md, Source popovers), here on the finding opened from the Findings list
// (the `.chat` rules had made it 320px and its own radius and padding), in light and dark at both window sizes.
// SHOTS=<dir> also saves a picture of each.
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const results = [];
const say = (id, ok, note = '') => { results.push([id, ok]); console.log(ok ? 'PASS' : 'FAIL', id, note); };
const browser = await launchChrome();
openOnFindings(browser);
const SHOTS = process.env.SHOTS || '';

for (const [width, height] of [[1280, 736], [1024, 640]]) {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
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
    await page.click('.flagrow');
    await page.waitForSelector('.opening .ref .rb');
    await page.hover('.opening .ref .rb');
    await page.waitForSelector('.pop', { state: 'visible' });
    await page.waitForTimeout(350);
    const wide = await page.evaluate(() => {
      return Math.round(document.querySelector('.ref .pop').getBoundingClientRect().width);
    });
    const name = `${scheme}-${width}x${height}`;
    say(`${name}-popover-is-360px-wide`, wide === 360, `${wide}px`);
    const look = await page.evaluate(() => {
      const style = getComputedStyle(document.querySelector('.ref .pop'));
      return `${style.borderTopLeftRadius} ${style.paddingTop} ${style.rowGap}`;
    });
    say(`${name}-popover-has-the-base-look`, look === '12px 10px 4px', look);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/popwidth-${name}.png` });
    say(`${name}-no-page-errors`, page.errors.length === 0, page.errors.join('; '));
    await ctx.close();
  }
}
await browser.close();
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
