// Opens a deal's finding on page 1 of a PDF served as source.pdf, for the browser suites that read a source's text.
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;

/** Creates a deal and returns its id and the id of a finding that has a source. */
async function newDeal(page) {
  await page.goto(URL);
  await page.waitForSelector('#fr-new');
  await page.click('#fr-new');
  await page.fill('#nd-name', 'Proseware');
  await page.click('#nd-paste');
  await page.fill('#nd-path', 'reports');
  await page.press('#nd-path', 'Enter');
  await page.click('#nd-create');
  await page.waitForSelector('#nd-create', { state: 'detached' });
  await page.waitForSelector('.dtabs');
  await page.waitForFunction(() => document.querySelectorAll('.flagrow').length === 3, null, { timeout: 30000 });
  const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
  const fid = await page.evaluate((d) => Object.values(store.get().findings)
    .find((x) => x.dealId === d && x.sources.length > 0).id, id);
  return { id, fid };
}

/** Points the finding's sources at page 1 of source.pdf, citing `quote`. */
function citeQuote(page, fid, quote) {
  return page.evaluate(([f, q]) => {
    const state = store.get();
    const finding = state.findings[f];
    const sources = finding.sources.map((source) => ({ ...source, loc: 'p. 1', quote: q }));
    window.__pdf = Object.fromEntries(sources.map((source) => [source.doc, { url: 'source.pdf' }]));
    store.set({ ...state, findings: { ...state.findings, [f]: { ...finding, sources } } });
  }, [fid, quote]);
}

/** Opens the finding's first source with `quote` cited on page 1 of the PDF. */
export async function openSource(browser, { bytes, quote, size = [1280, 736], colorScheme = 'light' }) {
  const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] }, colorScheme });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  await page.route('**/source.pdf*', (route) => route.fulfill({ body: bytes, contentType: 'application/pdf' }));
  const { id, fid } = await newDeal(page);
  await citeQuote(page, fid, quote);
  await page.goto(URL + `#finding-${id}-${fid}`);
  await page.waitForSelector('.opening');
  await page.click('.opening .ref .rb');
  await page.waitForSelector('.docpanel');
  await page.waitForSelector('.docbody .page.pdf.ready', { timeout: 20000 });
  return { ctx, page };
}
