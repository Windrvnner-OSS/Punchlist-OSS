// A cited phrase's popover shows the quote of each document's first citation as a short excerpt: as stored, at most
// three lines with an ellipsis, in both themes at both window sizes. SHOTS=<dir> also saves a picture of each.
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
const QUOTE = 'The Contract Price is a fixed lump sum and the Contractor shall achieve Substantial Completion by the '
  + 'Scheduled Completion Date, subject only to the relief events listed in Schedule 9. Delay damages accrue daily '
  + 'at the rate stated in clause 12.4 and are the Owner’s sole remedy for late completion, capped as set out there.';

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
    // the stored quote goes on the first source of every finding, then the page is drawn again
    await page.evaluate((quote) => {
      for (const finding of Object.values(store.get().findings)) {
        if (finding.sources?.[0]) finding.sources[0].quote = quote;
      }
    }, QUOTE);
    await page.click('.flagrow');
    await page.waitForSelector('.opening .ref .rb');
    await page.hover('.opening .ref .rb');
    await page.waitForSelector('.pop', { state: 'visible' });
    await page.waitForTimeout(350);
    const look = await page.evaluate(() => {
      const quote = document.querySelector('.ref .pop .pquote');
      if (!quote) return null;
      const pop = quote.closest('.pop').getBoundingClientRect();
      const box = quote.getBoundingClientRect();
      const style = getComputedStyle(quote);
      return {
        text: quote.textContent,
        lines: Math.round(box.height / parseFloat(style.lineHeight)),
        clipped: quote.scrollHeight > quote.clientHeight + 1,
        inside: box.left >= pop.left && box.right <= pop.right && box.bottom <= pop.bottom,
        size: style.fontSize,
        color: style.color,
      };
    });
    const name = `${scheme}-${width}x${height}`;
    say(`${name}-excerpt-shown-as-stored`, !!look && look.text === QUOTE, look && look.text.slice(0, 40));
    say(`${name}-excerpt-three-lines-then-ellipsis`, !!look && look.lines <= 3 && look.clipped, JSON.stringify(look));
    say(`${name}-excerpt-inside-the-popover`, !!look && look.inside && look.size === '12px');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/excerpt-${name}.png` });
    say(`${name}-no-page-errors`, page.errors.length === 0, page.errors.join('; '));
    await ctx.close();
  }
}
await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
