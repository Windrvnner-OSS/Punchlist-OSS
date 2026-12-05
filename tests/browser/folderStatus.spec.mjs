// Automatic data-room discovery and Overview status across 12 deals and 46 folders.
import { launchChrome } from './chrome.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, note);
};
const browser = await launchChrome();

const DEALS = [
  'Proseware', 'Wingtip', 'Coho', 'Alpine', 'Munson', 'Margie', 'Trey', 'Yonder',
  'Fourth Coffee', 'Wide World', 'City Power', 'First Up',
];
const COUNTS = [6, 5, 3, 4, 4, 3, 5, 3, 4, 3, 3, 3];
const SUBS = [
  '01 Corporate', '02 Commercial Contracts', '03 Finance', '04 Technical', '05 Permits and Consents', '06 Insurance',
];
const team = (name, index) => name === 'Coho' || (name === 'First Up' && index === 0);
const recorded = (name, index) => team(name, index)
  ? `X:\\Team\\Shared\\Project ${name}\\${SUBS[index]}`
  : `X:\\Deals\\2026\\Project ${name}\\Data Room\\${SUBS[index]}`;

const booted = (page) => page.waitForFunction(() => window.store?.get().boot.stage === 'ready');

/** Set unavailable paths before reloading so the normal startup discovery sees them. */
async function withDeals(away, wait, look = {}) {
  const [width, height] = look.size ?? [1280, 736];
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: look.scheme });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (error) => page.errors.push(error.message));
  await page.goto(URL);
  await booted(page);
  for (const [index, name] of DEALS.entries()) {
    const folders = Array.from({ length: COUNTS[index] }, (_, at) => ({
      path: recorded(name, at), label: '', files: 120, size: '0.3 GB',
    }));
    await page.evaluate(({ name, folders }) =>
      store.dispatch(store.commandNamed('CreateDeal'), { name, folders }, { quiet: true }), { name, folders });
  }
  const ids = await page.evaluate(() =>
    Object.fromEntries(Object.values(store.get().deals).map(({ name, id }) => [name.replace(/^Project /, ''), id])));
  const folders = DEALS.flatMap((name, index) =>
    Array.from({ length: COUNTS[index] }, (_, at) => ({ dealId: ids[name], folder: recorded(name, at) })));
  const empty = away.empty ? folders.filter((folder) => folder.dealId === ids[away.empty]) : null;
  await page.addInitScript(({ unavailable, wait }) => {
    window.__away = unavailable;
    window.__folderWait = wait;
  }, {
    unavailable: {
      folders: empty ? [] : folders,
      ...(empty ? { empty } : {}),
      ...(away.back ? { back: Date.now() + away.back } : {}),
    },
    wait,
  });
  await page.reload();
  await booted(page);
  return { ctx, page, ids, folders };
}
const toastText = (page) => page.$$eval('.toast .ttext', (rows) => rows.map((row) => row.textContent).join('|'));

// Nothing flashes while discovery is still running. Then one notice stays and Overview shows the missing rows.
{
  const { ctx, page, ids, folders } = await withDeals({}, 2500);
  say('scale', folders.length === 46 && Object.keys(ids).length === 12,
    `${folders.length} folders, ${Object.keys(ids).length} deals`);
  await page.goto(URL + '#overview-' + ids.Proseware).catch(() => {});
  await page.waitForTimeout(800);
  const during = { toast: await toastText(page), missing: await page.evaluate(() => store.get().ui.missingFolders) };
  say('quiet-while-looking', during.toast === '' && during.missing === null, JSON.stringify(during.toast));
  await page.waitForFunction(
    () => document.querySelector('.toast .ttext')?.textContent?.includes('on this PC'), null, { timeout: 8000 },
  );
  const said = await toastText(page);
  await page.waitForTimeout(9000); // A notice usually goes after 8 seconds. This one stays.
  say('missing-folder-notice-stays',
    said === '46 deal folders aren’t on this PC' && (await toastText(page)) === said
    && !(await page.$('.toast .tundo')),
    said);
  await page.goto(URL + '#overview-' + ids.Proseware);
  await page.waitForSelector('#ov-docs .dcrow[data-away]');
  const rows = await page.$$eval('#ov-docs .dcrow[data-away]',
    (rows) => rows.map((row) => row.querySelector('.rd')?.textContent ?? ''));
  say('overview-says-once', rows.length === 7 && rows[0] === 'Not on this PC' && rows.slice(1).every((t) => t === ''),
    JSON.stringify(rows));

  // A progress refresh keeps the unavailable folder notices and hides the read bars.
  const paths = folders.filter((folder) => folder.dealId === ids.Proseware).map((folder) => folder.folder);
  await page.evaluate(async ([id, paths]) => {
    const progress = store.services.ai.progress;
    store.services.ai.progress = async (dealId) => {
      const result = await progress(dealId);
      if (dealId !== id || !result.ok) return result;
      const counts = paths.map((folder) => ({ folder, files: 120, read: 0 }));
      return { ok: true, value: { ...result.value, folders: counts } };
    };
    await store.refreshProgress(id);
  }, [ids.Proseware, paths]);
  await page.waitForFunction((id) => store.get().progress[id]?.folders.some((folder) => folder.files === 120),
    ids.Proseware);
  const refreshed = await page.$$eval('#ov-docs .dcrow[data-away]', (rows) => rows.map((row) => ({
    text: row.querySelector('.rd').textContent, bar: !!row.querySelector('.fbar'),
  })));
  say('unavailable-folders-keep-one-notice-after-progress-refresh',
    refreshed.length === rows.length && refreshed.every(({ text, bar }, index) => text === rows[index] && !bar)
    && !(await page.$('#ov-core')), JSON.stringify(refreshed));

  await ctx.close();
}

// 8 a slow network drive that answers during the wait: nothing is ever said
{
  const { ctx, page } = await withDeals({ back: 1200 }, 3000);
  await page.waitForTimeout(4500);
  const quiet = { toast: await toastText(page), missing: await page.evaluate(() => store.get().ui.missingFolders) };
  say('slow-drive-says-nothing', !/on this PC/.test(quiet.toast) && quiet.missing === null, JSON.stringify(quiet));
  await ctx.close();
}

// Empty folders are shown in Overview without a missing-folder toast (#663).
for (const scheme of ['light', 'dark']) for (const size of [[1280, 736], [1024, 640]]) {
  const { ctx, page, ids } = await withDeals({ empty: 'Proseware' }, 300, { scheme, size });
  const tag = `${scheme} ${size.join('x')}`;
  await page.waitForTimeout(900);
  const state = await page.evaluate(() => store.get().ui.missingFolders);
  say(`empty-no-notice (${tag})`,
    !/on this PC/.test(await toastText(page)) && state?.missing === 0 && state?.empty?.length === 6,
    JSON.stringify(state?.empty?.length));
  await page.goto(URL + '#overview-' + ids.Proseware);
  await page.waitForSelector('#ov-docs .dcrow[data-empty]');
  const rows = await page.$$eval('#ov-docs .dcrow[data-empty]',
    (rows) => rows.map((row) => row.querySelector('.rd')?.textContent ?? ''));
  say(`empty-said-once (${tag})`, rows.length === 7 && rows[0] === 'Files not found'
    && (await page.$eval('#ov-docs .dcrow[data-empty] .rd', (e) => e.title))
      .startsWith('These folders open but have no files')
    && rows.slice(1).every((t) => t === '') && !(await page.$('#ov-docs .dcrow[data-empty] .fbar'))
    && (await page.$$('#ov-docs .dcrow[data-away]')).length === 0, JSON.stringify(rows));
  const fit = await page.evaluate(() => {
    const docs = document.getElementById('ov-docs');
    return docs.scrollWidth <= docs.clientWidth + 1
      && [...docs.querySelectorAll('.dcrow')].every((r) => r.scrollWidth <= r.clientWidth + 1);
  });
  say(`empty-rows-fit (${tag})`, fit);
  if (process.env.SHOTS) {
    await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15000 }).catch(() => {});
    await page.waitForFunction(
      () => document.getAnimations().every((a) => a.playState !== 'running'), null, { timeout: 5000 },
    ).catch(() => {});
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${process.env.SHOTS}/empty-folder-${scheme}-${size.join('x')}.png` });
  }
  if (scheme === 'dark' && size[0] === 1024) {
    // The drive connects late. Reopening the deal checks its folders and clears "Files not found".
    await page.evaluate(() => {
      window.__away = { ...window.__away, empty: [] };
    });
    await page.goto(URL + '#overview-' + ids.Wingtip);
    await page.waitForTimeout(300);
    await page.goto(URL + '#overview-' + ids.Proseware);
    await page.waitForFunction(
      () => !document.querySelector('#ov-docs .dcrow[data-empty]') && !!document.getElementById('ov-docs'),
      null, { timeout: 5000 },
    ).catch(() => {});
    const emptyCount = (await page.$$('#ov-docs .dcrow[data-empty]')).length;
    say('empty-clears-when-files-are-back', emptyCount === 0, String(emptyCount));
  }
  say(`empty-no-page-errors (${tag})`, page.errors.length === 0, page.errors.join(' | '));
  await ctx.close();
}

await browser.close();
const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
