import { followUp } from './followUp.mjs';

export async function checkDecisionDetails({ start, browser, URL, say, addQ }) {
  await checkDealDetails(start, URL, say, addQ);
  await checkFirmNameInSettings(start, say);
  await checkSettingsFitAndShortcuts(browser, URL, say);
  await checkSameNameDealRows(start, say);
  await checkFaintTextContrast(browser, URL, say);
}

async function checkDealDetails(start, URL, say, addQ) {
  const { ctx, page, id } = await start('dark');
  await checkChatCitationsAndActions(page, say);
  await checkQuestionOutsideFilter(page, id, URL, say, addQ);
  await ctx.close();
}

async function checkChatCitationsAndActions(page, say) {
  // a chat answer carries a citation per sentence, like a finding
  await page.click('.flagrow');
  await followUp(page, 'Why does this matter?');
  await page.waitForSelector('.msgs .ai:not(.pending):not(.failed) .ref .rb', { timeout: 10000 });
  const cited = await page.evaluate(() => ({
    refs: document.querySelectorAll('.msgs .ai .ref .rb').length,
    raw: /\[\d+\]/.test(document.querySelector('.msgs .ai').textContent),
    srcs: store
      .get()
      .threads[Object.keys(store.get().threads)[0]].at(-1)
      .sources.map((s) => s.doc),
  }));
  await page.locator('.msgs .ai .ref .rb').nth(1).click();
  await page.waitForSelector('.docnav', { timeout: 6000 });
  const opened = await page.evaluate(() => document.querySelector('#doc-menu')?.textContent ?? '');
  // what you sent is on the right and as wide as its words; the answer starts at the left edge
  const sides = await page.evaluate(messageSides);
  // "as wide as its words": the bubble holds its text and its padding, nothing more, whatever the font's widths
  const hugs = Math.abs(sides.spare) <= 2 && sides.meWidth < 260;
  const onRight = sides.meRight === 0 && sides.meLeftGap > 0;
  say('my-message-is-on-the-right', onRight && hugs && sides.aiLeft === 0, JSON.stringify(sides));
  say('chat-answer-cites-each-sentence',
    cited.refs >= 2 && !cited.raw && opened.includes(cited.srcs[1]),
    JSON.stringify({ cited, opened }));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => store.get().ui.doc == null && store.get().ui.docAside == null);
  await page.mouse.move(700, 70); // off the sentence, so its citation popup closes
  await page.evaluate(() => {
    const c = document.querySelector('.chat');
    c.scrollTop = c.scrollHeight;
  });
  await page.waitForTimeout(200);
  const reach = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.msgs .ai .acts button')]
      .find((x) => x.getAttribute('aria-label') === 'Add as question')
      .getBoundingClientRect();
    const c = document.getElementById('pcomposer').getBoundingClientRect();
    return b.bottom <= c.top;
  });
  say('answer-actions-clear-the-composer-when-scrolled-to-the-end', reach);
  await page.click('.msgs .ai .acts button[aria-label="Add as question"]');
  await page.waitForSelector('.card.addq textarea');
  say('markers-stay-out-of-a-question-made-from-an-answer',
    !/\[\d+\]/.test(await page.inputValue('.card.addq textarea'))
  );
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

function messageSides() {
  const meEl = document.querySelector('.msgs .me');
  const me = meEl.getBoundingClientRect();
  const ai = document.querySelector('.msgs .ai').getBoundingClientRect();
  const col = document.querySelector('.msgs').getBoundingClientRect();
  const text = document.createRange();
  text.selectNodeContents(meEl);
  const css = getComputedStyle(meEl);
  const edges = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'];
  const inset = edges.reduce((sum, name) => sum + parseFloat(css[name]), 0);
  return {
    meRight: Math.round(col.right - me.right),
    meLeftGap: Math.round(me.left - col.left),
    meWidth: Math.round(me.width),
    col: Math.round(col.width),
    aiLeft: Math.round(ai.left - col.left),
    spare: Math.round(me.width - text.getBoundingClientRect().width - inset),
  };
}
