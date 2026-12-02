// Opens reading mode on a 320-page PDF, deal length, for the reading suites (reading.spec.mjs, reopen.spec.mjs).
import { longPdf } from './longpdf.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const PAGES = 320;
const bytes = longPdf(PAGES);
const secondBytes = longPdf(PAGES - 1);

export async function openReading(
  browser,
  { pdf = true, size = [1280, 736], recordRuntime = false, samePage = false } = {},
) {
  const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] } });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  if (recordRuntime) await ctx.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...options) {
      if (message?.action === 'GetDocRequest') {
        window.__pdfPreviewRuntime = {
          apiVersion: message.data?.apiVersion,
          isEvalSupported: message.data?.evaluatorOptions?.isEvalSupported,
        };
      }
      return send.call(this, message, ...options);
    };
  });
  await page.route('**/long.pdf*', (route) => {
    const body = route.request().url().endsWith('?doc=1') ? secondBytes : bytes;
    return route.fulfill({ body, contentType: 'application/pdf' });
  });
  await page.goto(URL);
  await page.waitForSelector('#fr-new');
  await page.click('#fr-new');
  await page.fill('#nd-name', 'Proseware');
  await page.click('#nd-paste');
  await page.fill('#nd-path', 'reports');
  await page.press('#nd-path', 'Enter');
  await page.waitForSelector('.ndrow');
  await page.click('#nd-create');
  await page.waitForSelector('#nd-create', { state: 'detached' });
  await page.waitForSelector('.dtabs');
  await page.waitForFunction(() => document.querySelectorAll('.flagrow').length === 3, null, { timeout: 30000 });
  const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
  const fid = await page.evaluate((d) => Object.values(store.get().findings)
    .find((x) => x.dealId === d && x.sources.length > 1 && /p\. \d+/.test(x.sources[0].loc)).id, id);
  if (samePage) await citePdfPages(page, fid, 2);
  else if (pdf) await page.evaluate(() => { window.__pdf = { '*': { url: 'long.pdf' } }; });
  await page.goto(URL + `#finding-${id}-${fid}`); await page.waitForSelector('.opening');
  await page.click('.opening .ref .rb'); await page.waitForSelector('.docpanel');
  await page.waitForSelector(pdf ? '.docbody .page.pdf.ready' : '.docbody .page:not(.ph-page)', { timeout: 20000 });
  await layoutSettled(page);
  return { ctx, page, id, fid };
}

/**
 * Waits until the panel and its controls have stopped moving. The panel slides in over 420 ms and the controls move a
 * fraction of a pixel with it, after the page is drawn; a position taken before that rounds either way (#669). A
 * control that never stops moving fails with a message instead of waiting out the test timeout.
 */
export const layoutSettled = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const places = () => ['.docpanel', '.docnav', '.pgstack', '#zoom-in', '#doc-close', '#page-next']
    .map((selector) => document.querySelector(selector)?.getBoundingClientRect().left).join('|');
  const started = performance.now();
  let last = places();
  let since = started;
  const check = () => {
    const now = places();
    if (now !== last) {
      last = now;
      since = performance.now();
    }
    if (performance.now() - since >= 250) resolve();
    else if (performance.now() - started > 3000) reject(new Error(`layout never settled: ${now}`));
    else requestAnimationFrame(check);
  };
  check();
}));

export const bar = (page) => page.evaluate(() => {
  const text = (selector) => document.querySelector(selector)?.textContent;
  return {
    loc: text('#doc-menu .loc'),
    cnt: text('#doc-menu .cnt') || null,
    shown: text('.docbody .page .pg'),
    prev: document.querySelector('#page-prev')?.disabled,
    next: document.querySelector('#page-next')?.disabled,
    zoom: text('#zoom-reset:not(.off)') ?? null,
    width: Math.round(document.querySelector('.docbody .page').getBoundingClientRect().width),
    top: document.querySelector('.docbody').scrollTop,
  };
});
export const ready = (page, n) => page.waitForFunction(
  (n) => document.querySelector('.docbody .page.pdf.ready .pg')?.textContent === `Page ${n}`,
  n,
  { timeout: 8000 },
);

/** Reuse the long PDF generator for two files with distinct page counts. */
export async function citePdfPages(page, fid, secondPage) {
  await page.evaluate(([id, second]) => {
    const state = store.get();
    const finding = state.findings[id];
    const sources = finding.sources.map((source, i) => ({ ...source, loc: `p. ${i === 0 ? 2 : second}` }));
    window.__pdf = Object.fromEntries(sources.map((source, i) => [source.doc, { url: `long.pdf?doc=${i}` }]));
    store.set({ ...state, findings: { ...state.findings, [id]: { ...finding, sources } } });
  }, [fid, secondPage]);
}

export const sheetPosition = (page) => page.evaluate(() => {
  const body = document.querySelector('.docbody');
  const bodyBox = body.getBoundingClientRect();
  const cell = body.querySelector('.sheet td.hl').getBoundingClientRect();
  return {
    top: body.scrollTop,
    zoom: document.querySelector('#zoom-reset').textContent,
    aside: !!store.get().ui.docAside,
    visible: cell.top >= bodyBox.top && cell.bottom <= bodyBox.bottom,
  };
});
