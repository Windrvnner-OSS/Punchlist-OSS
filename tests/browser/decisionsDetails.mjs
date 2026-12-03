import { followUp } from './followUp.mjs';
import { waitForSavedRecord } from './savedState.mjs';

export async function checkDecisionDetails({ start, browser, URL, say, addQ, apart, toastsGone }) {
  await checkDealDetails(start, URL, say, addQ);
  await checkFirmNameInSettings(start, say);
  await checkSettingsFitAndShortcuts(browser, URL, say);
  await checkNewDealFieldsWithoutLists(browser, URL, say);
  await checkSameNameDealRows(start, say);
  await checkFaintTextContrast(browser, URL, say);
  await checkRemovedFolderContrast(start, URL, say, toastsGone);
}

async function checkDealDetails(start, URL, say, addQ) {
  const { ctx, page, id } = await start('dark');
  await checkFolderRelabeling(page, id, URL, say);
  const removeButton = await checkKeepFolder(page, id, say);
  await checkFolderRemovalAndUndo(page, id, say, removeButton);
  await checkFolderRestoreFromRow(page, id, say);
  await checkFolderRestoreByPath(page, id, URL, say);
  await checkChatCitationsAndActions(page, say);
  await checkQuestionOutsideFilter(page, id, URL, say, addQ);
  await ctx.close();
}

async function checkFolderRelabeling(page, id, URL, say) {
  // a deal's folders live in the Folders dialog, off the page; a label can be changed there, and more can be added
  const onPage = await page.evaluate(() => !!document.querySelector('.foldlist, .twocol #folders'));
  await page.goto(URL + '#overview-' + id);
  await page.waitForSelector('#f-folders');
  const notOnFindings = await page.evaluate(() => !document.querySelector('.fhead #f-folders'));
  await page.click('#f-folders');
  await page.waitForSelector('#folders .fdrow');
  // Choose Folders… is the one filled action while nothing waits
  const f0 = await page.evaluate(() => ({
    title: document.getElementById('nd-title').textContent,
    n: document.querySelectorAll('#folders .fdrow').length,
    label: document.querySelector('#folders .ef').value,
    files: document.querySelector('#folders .cnt').textContent,
    path: document.querySelector('#folders .p').textContent,
    pri: [...document.querySelectorAll('.nddlg .btn.pri:not(:disabled)')].map((b) => b.id).join(),
    add: !!document.getElementById('nd-create'),
    close: document.getElementById('nd-x').getAttribute('aria-label'),
  }));
  await page.fill('#folders .ef', 'Advisor reports');
  await page.press('#folders .ef', 'Tab');
  await waitForSavedRecord(page, 'deal', id, { 'folders.0.label': 'Advisor reports' });
  await page.click('#nd-x');
  await page.waitForSelector('#nd-title', { state: 'detached' });
  await page.reload();
  await page.waitForSelector('#f-folders');
  await page.click('#f-folders');
  await page.waitForSelector('#folders .fdrow');
  say('folders-in-their-dialog-and-relabeled',
    !onPage && notOnFindings && f0.title === 'Folders on Project Proseware' && f0.n === 1 &&
      f0.label === 'reports' && /files$/.test(f0.files) && f0.path === 'reports' && f0.pri === 'nd-browse' &&
      !f0.add && f0.close === 'Close' && (await page.inputValue('#folders .ef')) === 'Advisor reports',
    JSON.stringify({ onPage, f0 }));
}

async function checkKeepFolder(page, id, say) {
  // a folder can be taken off the deal from its row, and Undo puts it back as it was.
  // The × is flush with the row's edge: half a pixel allows for the dialog opening.
  const x = await page.evaluate(() => {
    const b = document.querySelector('#folders .fdrow .x');
    const r = b.getBoundingClientRect();
    const row = b.closest('.fdrow').getBoundingClientRect();
    const cnt = document.querySelector('#folders .cnt').getBoundingClientRect();
    return { label: b.getAttribute('aria-label'), inRow: r.right <= row.right + 0.5 && r.left > cnt.right };
  });
  // it asks first: Keep it comes back to the dialog with the folder still on the deal
  await page.click('#folders .fdrow .x');
  await page.waitForSelector('#ask-keep:focus');
  const askF = await page.evaluate(() => ({
    title: document.querySelector('#ask-title').textContent,
    go: document.querySelector('#ask-go').textContent,
    folders: !!document.querySelector('#folders'),
  }));
  await page.click('#ask-keep');
  await page.waitForSelector('#folders .fdrow .x:focus');
  const keptF = await page.evaluate((i) => ({
    n: store.get().deals[i].folders.length,
    focus: document.activeElement?.getAttribute('aria-label'),
  }), id);
  say('removing-a-folder-asks-first-and-keep-it-keeps-it',
    askF.title === 'Remove Advisor reports from Project Proseware?' && askF.go === 'Remove' && !askF.folders &&
      keptF.n === 1 && keptF.focus === 'Remove reports',
    JSON.stringify({ askF, keptF }));
  return x;
}

async function checkFolderRemovalAndUndo(page, id, say, x) {
  await page.click('#folders .fdrow .x');
  await page.click('#ask-go');
  await page.waitForFunction((i) => store.get().deals[i].folders.length === 0, id);
  // the removed folder's row stays, dimmed, under Removed, with Restore in place of the ×
  await page.waitForSelector('#folders .fdrow.gone');
  const gone = await page.evaluate(() => {
    const g = document.querySelector('#folders .fdrow.gone');
    const path = getComputedStyle(g.querySelector('.p'));
    const title = getComputedStyle(document.getElementById('nd-title'));
    return {
      sub: document.getElementById('folders-removed')?.textContent,
      rows: document.querySelectorAll('#folders .fdrow').length,
      put: g.querySelector('.btn')?.textContent,
      x: !!g.querySelector('.x'),
      edit: !!g.querySelector('.ef'),
      dim: path.opacity + ' ' + (path.color !== title.color),
      notice: [...document.querySelectorAll('.toasts .toast')].map((t) => t.textContent).join('|'),
    };
  });
  await page.click('.toasts .toast button:has-text("Undo")');
  await page.waitForFunction((dealId) => store.get().deals[dealId].folders.length === 1, id);
  await page.waitForSelector('#folders .fdrow.gone', { state: 'detached' });
  const back = await page.evaluate((i) => ({
    ...store.get().deals[i].folders[0],
    stage: store.get().deals[i].stage,
    gone: document.querySelectorAll('#folders .fdrow.gone').length,
  }), id);
  say('a-folder-is-removed-from-its-row-and-undo-brings-it-back',
    x.label === 'Remove reports' && x.inRow && gone.rows === 1 && gone.put === 'Restore' &&
      gone.sub === 'Removed' && !gone.x && !gone.edit && gone.dim === '1 true' &&
      gone.notice.includes('Advisor reports removed') && back.path === 'reports' &&
      back.label === 'Advisor reports' && back.indexed === back.files && back.stage === 'ready' && back.gone === 0,
    JSON.stringify({ x, gone, back }));
}

async function checkFolderRestoreFromRow(page, id, say) {
  // after the notice, Restore on the row brings it back as it was: nothing is indexed again
  await page.click('#folders .fdrow .x');
  await page.click('#ask-go');
  await page.waitForSelector('#folders .fdrow.gone');
  await page.evaluate(() => store.ui({ toasts: [] }));
  const runs = await page.evaluate(() => store.get().indexing);
  await page.click('#folders .fdrow.gone .btn');
  await page.waitForFunction((i) => store.get().deals[i].folders.length === 1, id);
  const put = await page.evaluate((i) => ({
    f: store.get().deals[i].folders[0],
    removed: store.get().deals[i].removed.length,
    rows: document.querySelectorAll('#folders .fdrow').length,
    gone: document.querySelectorAll('#folders .fdrow.gone').length,
    indexing: !!store.get().indexing[i],
  }), id);
  say('restore-on-a-removed-folder-row-keeps-what-was-indexed',
    put.f.path === 'reports' && put.f.indexed === put.f.files && put.removed === 0 && put.rows === 1 &&
      put.gone === 0 && !put.indexing && !runs[id],
    JSON.stringify(put));
}

async function checkFolderRestoreByPath(page, id, URL, say) {
  // its path added again restores it the same way, from what was indexed
  await page.click('#folders .fdrow .x');
  await page.click('#ask-go');
  await page.waitForSelector('#folders .fdrow.gone');
  await page.evaluate(() => store.ui({ toasts: [] }));
  await page.click('#nd-paste');
  await page.fill('#nd-path', 'reports');
  await page.press('#nd-path', 'Enter');
  await page.waitForFunction((dealId) => store.get().deals[dealId].folders.length === 1, id);
  await page.locator('.toasts .toast').filter({ hasText: 'restored' }).first().waitFor();
  const again = await page.evaluate((i) => ({
    f: store.get().deals[i].folders[0],
    removed: store.get().deals[i].removed.length,
    waiting: store.get().ui.newDeal?.folders.length ?? 0,
    typed: document.getElementById('nd-path')?.value,
    indexing: !!store.get().indexing[i],
    notice: [...document.querySelectorAll('.toasts .toast')].map((t) => t.textContent).join('|'),
  }), id);
  say('a-removed-folders-path-added-again-restores-it',
    again.f.indexed === again.f.files && again.removed === 0 && again.waiting === 0 && again.typed === '' &&
      !again.indexing && again.notice.includes('restored'),
    JSON.stringify(again));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#nd-title', { state: 'detached' });
  await page.goto(URL + '#deal-' + id);
  await page.waitForSelector('.fhead');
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
  await page.waitForSelector('#fr-new');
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

async function checkNewDealFieldsWithoutLists(browser, URL, say) {
  const ctx = await browser.newContext({ viewport: { width: 1024, height: 640 }, colorScheme: 'light' });
  const page = await ctx.newPage();
  await page.goto(URL);
  await page.waitForSelector('#fr-new');
  await page.click('#fr-new');
  await page.waitForSelector('#nd-name');
  const f = await page.evaluate(() =>
    ['nd-product', 'nd-sector', 'nd-technology']
      .map((id) => {
        const e = document.getElementById(id);
        return e ? `${e.tagName}:${e.getBoundingClientRect().width > 100}` : 'missing';
      })
      .join(',')
  );
  say('new-deal-asks-structure-sector-technology-without-lists', f === 'INPUT:true,INPUT:true,INPUT:true', f);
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
    await page.waitForSelector('#fr-new');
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

async function checkRemovedFolderContrast(start, URL, say, toastsGone) {
  for (const scheme of ['dark', 'light']) {
    const { ctx, page, id } = await start(scheme);
    await page.goto(URL + '#overview-' + id);
    await page.waitForSelector('#f-folders');
    await page.click('#f-folders');
    await page.waitForSelector('#folders .fdrow .x');
    await page.click('#folders .fdrow .x');
    await page.click('#ask-go');
    await page.waitForSelector('#folders .fdrow.gone');
    await toastsGone(page);
    const lum = (c) => {
      const f = (v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    // the words' color, then what is drawn behind them, read from a screenshot with the words hidden
    const ratio = async (sel) => {
      const el = await page.$(sel);
      const b = await el.boundingBox();
      const ink = await el.evaluate((e) => {
        const c = document.createElement('canvas').getContext('2d');
        c.fillStyle = getComputedStyle(e).color;
        const v = c.fillStyle;
        return v.startsWith('#')
          ? [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16))
          : v.match(/[\d.]+/g).slice(0, 3).map(Number);
      });
      await el.evaluate((e) => e.style.setProperty('color', 'transparent', 'important'));
      const png = await page.screenshot({ clip: { x: b.x, y: b.y, width: b.width, height: b.height } });
      await el.evaluate((e) => e.style.removeProperty('color'));
      const bg = await page.evaluate(async (a) => {
        const im = new Image();
        im.src = 'data:image/png;base64,' + a;
        await im.decode();
        const c = new OffscreenCanvas(im.width, im.height);
        const x = c.getContext('2d');
        x.drawImage(im, 0, 0);
        const d = x.getImageData(0, 0, im.width, im.height).data;
        const s = [0, 0, 0];
        for (let i = 0; i < d.length; i += 4) {
          s[0] += d[i];
          s[1] += d[i + 1];
          s[2] += d[i + 2];
        }
        return s.map((v) => v / (d.length / 4));
      }, png.toString('base64'));
      const [hi, lo] = [lum(ink), lum(bg)].sort((p, q) => q - p);
      return +((hi + 0.05) / (lo + 0.05)).toFixed(2);
    };
    // the removed folder's path and its name
    const r = { path: await ratio('#folders .fdrow.gone .p'), label: await ratio('#folders .fdrow.gone .fdname') };
    say(`${scheme}:removed-folder-text-meets-4.5`, r.path >= 4.5 && r.label >= 4.5, JSON.stringify(r));
    await ctx.close();
  }
}

/** Where the sent message and the answer sit in the conversation column, and the sent bubble's width beyond its
 *  text and padding (runs in the page). */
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
