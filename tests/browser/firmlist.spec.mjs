// The firm's checklist shelf and the deal screens that use the installed lists.
import { launchChrome } from './chrome.mjs';

const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const results = []; const say = (id, ok, note = '') => { results.push([id, ok]); console.log(ok ? 'PASS' : 'FAIL', id, note); };
const browser = await launchChrome();

async function start(size = [1280, 736], scheme = 'dark', beforeDeal) {
  const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] }, colorScheme: scheme }); const page = await ctx.newPage(); page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL); await page.waitForSelector('#fr-new');
  await beforeDeal?.(page);
  await page.click('#fr-new'); await page.fill('#nd-name', 'Proseware'); await page.click('#nd-create'); await page.waitForSelector('#ov-details');
  return { ctx, page, id: await page.evaluate(() => Object.values(store.get().deals)[0].id) };
}

async function seedList(page, layer, name, entries) {
  await page.evaluate(async ({ layer, name, entries }) => {
    const items = entries.map((item) => typeof item === 'string' ? { text: item } : item);
    const list = { layer, name, items, file: '', fileDate: '' };
    const result = await store.dispatch(store.commandNamed('BringInList'), { list }, { quiet: true });
    if (!result.ok) throw new Error(result.error.message);
  }, { layer, name, entries });
}

async function openShelf(page) {
  await page.click('#u-menu');
  await page.click('#s-checklist-open');
  await page.waitForSelector('.fl-sec');
}

const itemsOf = (page, id) => page.evaluate((dealId) => Object.values(store.get().items)
  .filter((item) => item.dealId === dealId).map(({ text, off }) => [text, off]).sort(), id);

{ // The New deal form picks from the firm's lists, with search once there are many; changing a list offers to turn off the old one's items
  const { ctx, page } = await start();
  await seedList(page, 'technology', 'LNG', [
    'LNG supply agreement executed', 'Marine terminal permits in place', 'Insurance is in place',
  ]);
  await seedList(page, 'technology', 'CCGT', ['Air permit issued', 'Insurance is in place']);
  for (const name of ['Biomass', 'Geothermal', 'Hydro', 'Nuclear', 'Offshore wind', 'Onshore wind', 'Solar']) {
    await seedList(page, 'technology', name, [`${name} study reviewed`]);
  }
  await page.click('#new-deal'); await page.waitForSelector('#nd-name, #add-new'); if (await page.$('#add-new')) await page.click('#add-new'); await page.fill('#nd-name', 'Coho'); await page.click('#nd-technology > button'); await page.waitForSelector('#nd-technology-menu input');
  const searchFirst = await page.evaluate(() => document.activeElement?.matches('#nd-technology-menu input'));
  await page.keyboard.type('ln'); const shown = await page.$$eval('#nd-technology-menu .scroll [data-pick]', (b) => b.map((x) => x.dataset.pick));
  await page.keyboard.press('Escape'); const keptDialog = !!(await page.$('#nd-name')) && !(await page.$('#nd-technology-menu'));
  await page.click('#nd-technology > button'); await page.keyboard.type('lng'); await page.keyboard.press('Enter');
  say('New deal: 9 lists open on a search box, typing narrows them, Escape closes only the menu, Enter picks the first', searchFirst && JSON.stringify(shown) === '["LNG"]' && keptDialog && (await page.textContent('#nd-technology > button')) === 'LNG', JSON.stringify({ searchFirst, shown, keptDialog }));
  await page.click('#nd-create'); await page.waitForFunction(() => /Coho/.test(document.querySelector('h1')?.textContent ?? '') && document.querySelector('#pick-technology > button'));
  const id = await page.evaluate(() => Object.values(store.get().deals).find((d) => d.name.includes('Coho')).id); await page.evaluate(() => { for (const t of store.get().ui.toasts) store.dismissToast(t.id); });
  const made = await itemsOf(page, id);
  say('a deal created with LNG starts with LNG’s items', made.length === 3 && made.every(([, off]) => !off), JSON.stringify(made));
  const coho = () => page.evaluate(() =>
    Object.values(store.get().deals).find((d) => d.name.includes('Coho')).technology);
  // a swap that turns items off asks first; Keep it, and Escape, leave the deal as it was
  await page.click('#pick-technology > button'); await page.keyboard.type('ccgt'); await page.keyboard.press('Enter');
  await page.waitForSelector('#ask-keep:focus');
  const ask = await page.evaluate(() => ({ title: document.querySelector('#ask-title').textContent, text: document.querySelector('#ask-text').textContent, go: document.querySelector('#ask-go').textContent }));
  await page.click('#ask-keep'); await page.waitForFunction(() => !document.querySelector('.scrim'));
  const kept = { tech: await coho(), items: await itemsOf(page, id) };
  await page.click('#pick-technology > button'); await page.keyboard.type('ccgt'); await page.keyboard.press('Enter'); await page.waitForSelector('#ask-keep:focus');
  await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('.scrim'));
  const escaped = await coho();
  say('picking CCGT asks first, with how many items go off and come on; Keep it and Escape change nothing', ask.title === 'Switch Technology to CCGT?' && ask.text === '2 checklist items go off and 1 comes on.' && ask.go === 'Switch'
    && kept.tech === 'LNG' && JSON.stringify(kept.items) === JSON.stringify(made) && escaped === 'LNG', JSON.stringify({ ask, kept, escaped }));
  await page.click('#pick-technology > button'); await page.keyboard.type('ccgt'); await page.keyboard.press('Enter'); await page.waitForSelector('#ask-go'); await page.click('#ask-go');
  await page.waitForFunction(() => /Technology set to CCGT/.test(document.querySelector('#toast')?.textContent ?? ''));
  const toast = await page.textContent('#toast');
  const changed = await itemsOf(page, id);
  say('Switch swaps lists: the 2 items only LNG brought go off, the shared item stays on, the toast says so', /Technology set to CCGT · 2 items off · 1 added/.test(toast)
    && JSON.stringify(changed) === JSON.stringify([['Air permit issued', false], ['Insurance is in place', false], ['LNG supply agreement executed', true], ['Marine terminal permits in place', true]]), JSON.stringify({ toast, changed }));
  await page.click('#toast .tundo'); await page.waitForFunction(() => Object.values(store.get().deals).find((d) => d.name.includes('Coho')).technology === 'LNG');
  const undone = await itemsOf(page, id);
  say('Undo puts LNG back with its items on and turns CCGT’s new item off', JSON.stringify(undone) === JSON.stringify([['Air permit issued', true], ['Insurance is in place', false], ['LNG supply agreement executed', false], ['Marine terminal permits in place', false]]), JSON.stringify(undone));
  await page.click('#pick-technology > button'); await page.keyboard.type('ccgt'); await page.keyboard.press('Enter'); await page.waitForSelector('#ask-go'); await page.click('#ask-go');
  for (let i = 0; i < 50 && (await coho()) !== 'CCGT'; i++) await page.waitForTimeout(50);
  const again = await itemsOf(page, id);
  say('picked again, CCGT’s turned-off item comes back on and LNG’s go off', JSON.stringify(again) === JSON.stringify(changed), JSON.stringify(again));
  say('no errors on the page', page.errors.length === 0, JSON.stringify(page.errors));
  await ctx.close();
}

{ // The Checklist still groups installed items by list, section and subsection.
  const prepareGeneral = (page) => seedList(page, 'broad', '', [
    { section: 'Finance', subsection: 'Model', text: 'The model is audited' },
    { section: 'Finance', subsection: 'Model', text: 'Reserves are funded' },
    { section: 'Finance', subsection: 'Funding', text: 'Equity is committed' },
    { section: 'Legal', text: 'Approvals are in place' },
  ]);
  const { ctx, page, id } = await start(undefined, undefined, prepareGeneral);
  await page.goto(URL + '#checklist-' + id); await page.waitForSelector('#ck-rows .ckrow');
  const seen = await page.$$eval('#ck-rows > *', (els) => els.map((e) => e.classList.contains('ckrow') ? e.querySelector('.it').textContent : `${e.className}:${e.firstChild.textContent}`));
  say('the Checklist shows each list, section and subsection above its items, in the file’s order', JSON.stringify(seen) === JSON.stringify(['ckgroup:General', 'cksec:Finance', 'cksub:Model', 'The model is audited', 'Reserves are funded', 'cksub:Funding', 'Equity is committed', 'cksec:Legal', 'Approvals are in place']), JSON.stringify(seen));
  say('no errors on the page', page.errors.length === 0, JSON.stringify(page.errors));
  await ctx.close();
}

{ // One list changed on two PCs at once: only its row asks for a choice, the others stay as they are, and keeping a version ends it
  const { ctx, page } = await start();
  await seedList(page, 'broad', '', ['Executed agreements']);
  await seedList(page, 'sector', 'Solar', ['Land agreements', 'Grid studies']);
  await openShelf(page);
  const sid = await page.evaluate(async () => { const l = Object.values(store.get().firmList).find((x) => x.name === 'Solar');
    await __peer.edit(l.id, { items: [...l.items.slice(1), ...l.items.slice(0, 1), { text: 'Spare inverters held on site' }] }); return l.id; });
  await page.waitForSelector('[data-choose]');
  await page.click('[data-choose]'); await page.waitForSelector('#fl-back');
  const view = await page.evaluate(() => [...document.querySelectorAll('.cfl-f[data-field=items] .cfl-val')].map((v) => v.innerText));
  say('the choice names the item only the other PC’s version holds', view.length === 2 && view.some((t) => t.includes('· Spare inverters held on site')), JSON.stringify(view));
  await page.click('#fl-back'); await page.waitForSelector('[data-choose]');
  await page.click('[data-choose]'); await page.waitForSelector('#fl-back');
  await page.click('.cfl-v[role="radio"] >> nth=0'); await page.click('.cfl-keep'); await page.waitForFunction((id) => !store.get().conflicts[id], sid, { timeout: 10000 });
  await page.waitForSelector('.fl-row[data-list=Solar] .meta');
  say('keeping a version returns to the shelf without a conflict action', !(await page.$('[data-choose]')));
  say('no errors on the page', page.errors.length === 0, JSON.stringify(page.errors));
  await ctx.close();
}

{ // Each dialog fits the window without sideways scrolling, in dark and light, at the two sizes screens are checked at
  for (const size of [[1280, 736], [1024, 640]]) for (const scheme of ['dark', 'light']) {
    const { ctx, page } = await start(size, scheme);
    // measured with no notice showing: while one shows, a dialog sits below it and may scroll (polish.spec checks that case)
    await page.waitForFunction(() => !document.querySelector('.toasts .toast'), null, { timeout: 15000 });
    await page.click('#u-menu'); await page.waitForSelector('#s-checklist');
    // the desktop app adds a Punchlist folder row (connect.tsx) and a sign-in row (signin.tsx); they are put in as rendered there, so Settings is checked with them too
    const settings = await page.evaluate(() => { const fits = () => { const d = document.querySelector('.setdlg'); return d.scrollHeight <= d.clientHeight + 1; }; const browser = fits();
      document.querySelector('#s-theme').closest('.srow').insertAdjacentHTML('beforebegin',
        '<div class="srow top" id="s-shared"><div class="k">Punchlist Folder</div>'
        + '<div class="cf-set"><div class="cf-line"><span class="cf-now">C:\\Deals\\Shared</span>'
        + '<button type="button" class="btn sm">Change…</button></div></div></div>');
      document.querySelector('.setdlg .srow').insertAdjacentHTML('afterend',
        '<div class="srow top" id="s-signin"><div class="k">Intelligence Sign-In</div>'
        + '<div class="cf-set"><div class="cf-line"><span class="cf-now">Signed in</span>'
        + '<button type="button" class="btn sm">Sign Out</button></div></div></div>');
      const desktop = fits(); document.querySelector('#s-shared').remove(); document.querySelector('#s-signin').remove(); return browser && desktop; });
    await page.click('#s-checklist-open');
    await page.waitForSelector('.fl-sec');
    const fits = await page.evaluate(() => {
      const dialog = document.querySelector('.imdlg');
      const bounds = dialog.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && dialog.scrollWidth <= dialog.clientWidth + 1;
    });
    say(`Settings and the firm checklist shelf fit · ${size.join('x')} ${scheme}`, settings && fits);
    await ctx.close();
  }
}

await browser.close();
const failed = results.filter(([, ok]) => !ok).length; console.log(`\n${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
