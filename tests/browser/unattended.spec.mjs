import assert from 'node:assert/strict';
import { launchChrome } from './chrome.mjs';

const url = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const browser = await launchChrome();
try {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    let store;
    window.unattended = { discovered: [], refreshed: [] };
    Object.defineProperty(window, 'store', {
      get: () => store,
      set(value) {
        store = value;
        const { docs } = store.services;
        const find = docs.findFolders;
        docs.findFolders = (ids) => {
          window.unattended.discovered.push(ids);
          return find(ids);
        };
        docs.freshen = async (id) => {
          window.unattended.refreshed.push(id);
          return { ok: true, value: 'unknown' };
        };
      },
    });
  });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  const dealId = await page.evaluate(async () => {
    const { store } = window;
    const result = await store.dispatch(store.commandNamed('CreateDeal'), { name: 'Unattended fixture', folders: [] });
    if (!result.ok) throw new Error(result.error.message);
    return Object.keys(store.get().deals)[0];
  });
  await page.goto(url);
  await page.waitForFunction((id) => window.unattended.discovered.some((ids) => ids.includes(id)), dealId);
  assert.deepEqual(await page.evaluate(() => window.unattended.refreshed), []);
  await page.evaluate((id) => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    location.hash = `deal-${id}`;
  }, dealId);
  await page.waitForFunction((id) =>
    window.store.get().dealLoad[id] === 'loaded' && window.unattended.refreshed.includes(id), dealId);
  assert.deepEqual(await page.evaluate(() => window.unattended.refreshed), [dealId]);
  const focuses = await page.evaluate(() => {
    let refreshes = 0;
    let closes = 0;
    store.refreshSync = async () => { refreshes++; };
    store.closing = () => { closes++; };
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new Event('focus'));
    const cached = { refreshes, closes };
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    window.dispatchEvent(new Event('focus'));
    return { cached, retired: { refreshes, closes } };
  });
  assert.deepEqual(focuses, {
    cached: { refreshes: 2, closes: 0 },
    retired: { refreshes: 2, closes: 1 },
  }, 'cached pagehide preserves focus admission and repeated exit retires it once');
  console.log('PASS local startup discovers deals, and opening one loads records and refreshes documents');
  console.log('1/1 passed');
} finally {
  await browser.close();
}
