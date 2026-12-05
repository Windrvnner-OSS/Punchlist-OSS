/** Exercise the real pointer events and notice timer in a context with its own clock (#101). */
export async function noticeClock(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 736 } });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
    const start = Date.now();
    await page.clock.install({ time: start });
    await page.clock.pauseAt(start + 10_000);

    const text = 'Stay while I read you';
    await page.evaluate((text) => store.toast(text, 'done', { label: 'Undo', run() {} }), text);
    const notice = page.locator('.toast').filter({ hasText: text });
    await notice.hover();
    await page.clock.fastForward(9_200);
    const held = await notice.isVisible();

    await page.mouse.move(2, 400);
    await page.clock.fastForward(7_999);
    const beforeDeadline = await notice.isVisible();
    await page.clock.runFor(1);
    const expired = !(await notice.isVisible());
    return { held, beforeDeadline, expired };
  } finally {
    await context.close();
  }
}
