
export async function checkDecisionDetails({ start, browser, URL, say, addQ }) {
  await checkDealDetails(start, URL, say, addQ);
  await checkFirmNameInSettings(start, say);
  await checkSettingsFitAndShortcuts(browser, URL, say);
  await checkSameNameDealRows(start, say);
  await checkFaintTextContrast(browser, URL, say);
}

async function checkDealDetails(start, URL, say, addQ) {
  const { ctx, page, id } = await start('dark');
  await checkQuestionOutsideFilter(page, id, URL, say, addQ);
  await ctx.close();
}

async function checkQuestionOutsideFilter(page, id, URL, say, addQ) {
  // the open question that stops matching the filter stays, and says so
  await page.goto(URL + '#qa-' + id);
  await page.waitForSelector('#qa-add');
  const q = await addQ(page, 'Is the lock-up test in the credit agreement?');
  await page.click('.det #q-ws');
  await page.click('#q-ws-legal'); /* Workstream is a button with its own list, as Status is */
  await page.waitForFunction((x) => store.get().questions[x].workstream === 'Legal', q);
  await page.click('#qa-ws');
  await page.click('.wsmenu label:has(input[value="Legal"])');
  const inFilter = await page.evaluate(() => !!document.querySelector('.md .li.offfilter'));
  await page.click('.det #q-ws');
  await page.click('#q-ws-tax');
  await page.waitForFunction((x) => store.get().questions[x].workstream === 'Tax', q);
  const off = await page.evaluate(() => ({
    rows: document.querySelectorAll('.md .li').length,
    mark: document.querySelector('.md .li.offfilter')?.title ?? '',
    cls: document.querySelector('.md .li').classList.contains('offfilter'),
  }));
  say('open-question-outside-the-filter-is-marked',
    !inFilter && off.rows === 1 && off.mark === 'Outside this filter' && off.cls,
    JSON.stringify(off));
  say('no-page-errors-second-batch', page.errors.length === 0, JSON.stringify(page.errors));
}

async function checkFirmNameInSettings(start, say) {
  for (const scheme of ['dark', 'light']) {
    const { ctx, page, id } = await start(scheme);
    const asked = (text) =>
      page.evaluate(
        async ([d, t]) => {
          await store.dispatch(store.commandNamed('CreateQuestion'), { dealId: d, text: t });
          return Object.values(store.get().questions).find((q) => q.text === t).askedBy;
        },
        [id, text]
      );
    say(`firm-from-the-control-file-${scheme}`, (await asked('Who holds the land rights?')) === '[firm name]');
    await page.click('#u-menu');
    await page.waitForSelector('#s-theme');
    await page.waitForTimeout(300);
    const open = await page.evaluate(() => ({
      sub: document.querySelector('.sdlg .who').textContent,
      firm: !!document.getElementById('s-firm'),
      focus: document.activeElement?.getAttribute('data-theme-pick'),
      fits: document.querySelector('.sdlg').getBoundingClientRect().bottom <= innerHeight,
    }));
    say(`no-firm-input-in-settings-${scheme}`,
      !open.firm && open.focus === 'system' && open.fits,
      JSON.stringify(open));
    const rail = await page.evaluate(() => ({
      text: document.getElementById('u-menu').textContent.trim(),
      gearRight: Math.round(
        document.getElementById('u-menu').getBoundingClientRect().right -
          document.getElementById('u-gear').getBoundingClientRect().right
      ),
    }));
    say(`name-alone-in-settings-and-the-rail-${scheme}`,
      open.sub === 'Jjdoe' && rail.text === 'Jjdoe' && rail.gearRight >= 0 && rail.gearRight <= 10,
      JSON.stringify({ sub: open.sub, rail }));
    say(`firm-no-errors-${scheme}`, page.errors.length === 0, page.errors.join(' | '));
    await ctx.close();
  }
}

async function checkSettingsFitAndShortcuts(browser, URL, say) {
  const ctx = await browser.newContext({ viewport: { width: 1024, height: 640 }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  await page.goto(URL);
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  await page.click('#u-menu');
  await page.waitForSelector('#s-theme');
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => {
    const d = document.querySelector('.sdlg').getBoundingClientRect();
    return { top: Math.round(d.top), bottom: Math.round(d.bottom), h: innerHeight };
  });
  say('settings-fits-the-smallest-window', r.top >= 0 && r.bottom <= r.h, JSON.stringify(r));
  // each key cap with its title-case name beside it, in two columns of four rows; the full description is the
  // tooltip and what a screen reader reads
  const keys = await page.evaluate(() =>
    [...document.querySelectorAll('.keylist dt')].map((dt) => {
      const name = dt.nextElementSibling;
      const box = dt.getBoundingClientRect();
      return {
        k: dt.textContent,
        h: Math.round(box.height),
        top: Math.round(box.top),
        keyTip: dt.title,
        tip: name.title,
        name: name.textContent,
        sr: name.getAttribute('aria-label'),
      };
    })
  );
  const rows = new Set(keys.map((x) => x.top)).size;
  const named = keys.every((x) => x.h <= 24 && !x.keyTip && x.tip && x.tip === x.sr && x.name && x.name !== x.tip);
  say('settings-keys-are-named-in-two-columns',
    keys.length === 8 && rows === 4 && named &&
      keys.some((x) => x.k === 'PgUp PgDn' && x.name === 'Previous or Next Page'),
    JSON.stringify(keys));
  await ctx.close();
}

async function checkSameNameDealRows(start, say) {
  for (const scheme of ['dark', 'light']) {
    const { ctx, page } = await start(scheme);
    await page.setViewportSize({ width: 1024, height: 640 });
    await page.evaluate(async () => {
      await store.dispatch(store.commandNamed('CreateDeal'), {
        name: 'Proseware',
        folders: [],
        counterparty: 'Tailwind Partners',
      });
    });
    await page.waitForFunction(() => document.querySelectorAll('.rail a.dealrow .dtw').length === 2);
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('.rail a.dealrow')]
        .filter((a) => a.querySelector('.dtw'))
        .map((a) => ({
          name: a.querySelector('.dn1').textContent,
          w: Math.round(a.querySelector('.dn1').getBoundingClientRect().width),
          full: a.querySelector('.dn1').scrollWidth <= a.querySelector('.dn1').clientWidth,
          twin: a.querySelector('.dtw').textContent,
          twinFull: a.querySelector('.dtw').scrollWidth <= a.querySelector('.dtw').clientWidth,
          title: a.title,
        }))
    );
    say(`same-name-rows-keep-the-name-${scheme}`,
      rows.length === 2 &&
        rows.every(
          (r) =>
            r.name === 'Project Proseware' && r.full && r.w > 60 && r.title.startsWith('Project Proseware · ')
        ) && rows.every((r) => r.twinFull) &&
        rows.some((r) => r.twin === 'Tailwind Partners' && / · [A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(r.title)),
      JSON.stringify(rows));
    await ctx.close();
  }
}

async function checkFaintTextContrast(browser, URL, say) {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 736 }, colorScheme: scheme });
    const page = await ctx.newPage();
    await page.goto(URL);
    await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
    const ratio = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const hex = (v) => {
        const h = v.trim().replace('#', '');
        return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
      };
      const lum = (c) => {
        const f = (x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
      };
      const a = lum(hex(cs.getPropertyValue('--ink-3')));
      const b = lum(hex(cs.getPropertyValue('--surface')));
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    say(`${scheme}:faint-text-contrast`, ratio >= 4.5, ratio.toFixed(2));
    await ctx.close();
  }
}
