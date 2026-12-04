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

export async function captureResponseAtExit(page, questionId) {
  const latest = '  Latest response before exit.\nKeep the exact spacing.  ';
  return page.evaluate(({ questionId, latest }) => {
    const capturedAtClose = [];
    const closing = store.closing.bind(store);
    store.closing = () => {
      const kept = JSON.parse(localStorage.getItem('dil/1/kept-drafts') ?? '{}');
      capturedAtClose.push(kept['edit-field']?.find(([key]) => key === questionId + ':response')?.[1]?.text);
      closing();
    };
    const field = document.querySelector('.qpanel [aria-label="Response"]');
    field.focus();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
    field.value = latest;
    field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    return capturedAtClose;
  }, { questionId, latest });
}
