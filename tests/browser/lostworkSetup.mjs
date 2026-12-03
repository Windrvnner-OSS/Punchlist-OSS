export const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;

export async function open(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 736 } });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL);
  await page.waitForSelector('#fr-new');
  return { ctx, page };
}

export async function dealOnFindings(page, name = 'Proseware') {
  await page.click('#fr-new');
  await page.fill('#nd-name', name);
  await page.click('#nd-paste');
  await page.fill('#nd-path', 'reports');
  await page.press('#nd-path', 'Enter');
  await page.waitForSelector('.ndrow');
  await page.click('#nd-create');
  await page.waitForFunction(() => document.querySelectorAll('.flagrow').length === 3, null, {
    timeout: 30000,
  });
  return page.evaluate(() => Object.values(store.get().deals)[0].id);
}
