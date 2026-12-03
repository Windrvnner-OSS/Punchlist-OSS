import { addQuestion } from './addQuestion.mjs';
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { waitForSavedRecord } from './savedState.mjs';
import {
  focusId,
  fresh as openPage,
  newDeal,
  qs,
  readCsvFile,
  transferFiles,
  URL,
} from './transferSetup.mjs';
import path from 'node:path';

const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, note);
};
const browser = await launchChrome();
openOnFindings(browser);
const fresh = (options) => openPage(browser, options);
const { tmp, file } = transferFiles();

try {
  // ---- 2 Excel's two date systems: read through LibreOffice, tested in tests/backend/sheets.test.ts (the stand-
  // in reads CSV only)

  // ---- 3 findings export, settings, search ----------------------------------------------
  {
    const { ctx, page } = await fresh({ colorScheme: 'dark' });
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Proseware');
    await page.click('#nd-paste');
    await page.fill('#nd-path', 'reports');
    await page.press('#nd-path', 'Enter');
    await page.waitForSelector('.ndrow');
    await page.click('#nd-create');
    await page.waitForSelector('#nd-create', { state: 'detached' });
    await page.waitForSelector('.dtabs');
    await page.waitForFunction(() => document.querySelectorAll('.flagrow').length === 3, null, {
      timeout: 30000,
    });
    const proseware = await page.evaluate(() => Object.values(store.get().deals)[0].id);
    await page.click('#f-more');
    await page.click('#f-export');
    await page.waitForSelector('.xdlg');
    say('findings-export-dialog', (await page.textContent('#fx-count')) === '3 findings');
    await page.check('#fx-rev');
    say(
      'findings-export-reviewed-only',
      (await page.textContent('#fx-count')) === '0 findings' && (await page.isDisabled('#fx-go')),
    );
    await page.uncheck('#fx-rev');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#fx-go')]);
    const out = path.join(tmp, 'f.csv');
    await dl.saveAs(out);
    const rows = readCsvFile(out);
    say(
      'findings-export-file',
      dl.suggestedFilename() === 'Project Proseware findings.csv' &&
        rows.length === 4 &&
        rows[0][0] === 'Title' &&
        rows[0][1] === 'Detail' &&
        !rows[0].includes('Id') &&
        !rows[0].includes('Reviewed by') &&
        rows[1][1].length > 20 &&
        !/\[\d\]/.test(rows[1][1]) &&
        rows[1][3] === 'Open' &&
        rows[1][5] === 'AI' &&
        /\.pdf|\.xlsx/.test(rows[1][7]),
      JSON.stringify(rows.slice(0, 2)),
    );

    // settings
    await page.click('#u-menu');
    await page.waitForSelector('#s-theme');
    const s0 = await page.evaluate(() => ({
      name: document.getElementById('s-name').textContent,
      on: document.querySelector('#s-theme .on').textContent,
      theme: document.documentElement.dataset.theme,
      models: document.querySelectorAll('#s-model button').length,
      keys: document.querySelectorAll('.keylist dt').length,
    }));
    say(
      'settings-opens',
      s0.name === 'jdoe' &&
        s0.on === 'Match Windows' &&
        s0.theme === 'dark' &&
        s0.models === 3 &&
        s0.keys === 8,
      JSON.stringify(s0),
    );
    await page.click('[data-theme-pick="light"]');
    say(
      'theme-light-applies',
      (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light',
    );
    await page.click('#s-model button:has-text("Thorough")');
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(150);
    say(
      'ctrl-k-ignored-over-dialog',
      !(await page.evaluate(() => store.get().ui.palette || document.activeElement?.id === 'pal-in')) &&
        !!(await page.$('#s-theme')),
    );
    await page.keyboard.press('Escape');
    say(
      'settings-escape-returns-focus',
      !(await page.$('#s-theme')) &&
        (await focusId(page)) === 'u-menu' &&
        !(await page.evaluate(() => document.getElementById('app').inert)),
      await focusId(page),
    );
    await page.reload();
    await page.waitForSelector('.flagrow');
    const s1 = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      model: store.get().model,
    }));
    say('settings-persist', s1.theme === 'light' && s1.model === 'thorough', JSON.stringify(s1));
    await page.click('#u-menu');
    await page.click('[data-theme-pick="system"]');
    await page.keyboard.press('Escape');
    await page.emulateMedia({ colorScheme: 'light' });
    await page
      .waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 2000 })
      .catch(() => {});
    const sysL = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page
      .waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 2000 })
      .catch(() => {});
    const sysD = await page.evaluate(() => document.documentElement.dataset.theme);
    say('theme-follows-windows', sysL === 'light' && sysD === 'dark', sysL + '/' + sysD);

    // a second deal with a question, then a fresh session where neither deal has been opened
    const other = await newDeal(page, 'Wingtip');
    await page.goto(URL + '#qa-' + other);
    await page.waitForSelector('#qa-add');
    const qid = await addQuestion(page, 'Who holds the substation lease?');
    await page.click('.det #q-status');
    await page.click('#q-st-closed');
    await waitForSavedRecord(page, 'question', qid, { status: 'closed' });
    await page.goto(URL + '#deals');
    await page.reload();
    await page.waitForSelector('#hask');
    say('search-starts-unloaded', await page.evaluate(() => Object.keys(store.get().questions).length === 0));
    // search is the field in the rail: Ctrl K puts the cursor in it, nothing opens in the middle of the window,
    // the app stays live
    await page.keyboard.press('Control+k');
    await page.waitForFunction(() => document.activeElement?.id === 'pal-in');
    const p0 = await page.evaluate(() => ({
      focus: document.activeElement.id,
      inRail: !!document.querySelector('.rail #pal-in'),
      drop: !!document.getElementById('pal-drop'),
      inert: document.getElementById('app').inert,
      centered: !!document.querySelector('.pal'),
      fields: document.querySelectorAll('#pal-in').length,
      button: !!document.getElementById('open-search'),
    }));
    say(
      'search-is-one-field-in-the-rail',
      p0.focus === 'pal-in' &&
        p0.inRail &&
        !p0.drop &&
        !p0.inert &&
        !p0.centered &&
        p0.fields === 1 &&
        !p0.button,
      JSON.stringify(p0),
    );
    const glass = await page.evaluate(() => [
      getComputedStyle(document.querySelector('.askbox.glass')).backdropFilter,
      getComputedStyle(document.querySelector('.rail')).backdropFilter,
    ]);
    say(
      'built-css-keeps-glass-blur',
      glass.every((x) => /blur\(/.test(x)),
      JSON.stringify(glass),
    );
    const opts = '#pal-res button:not(.pmore)';
    await page.keyboard.type('substation');
    await page.waitForFunction((o) => document.querySelectorAll(o).length >= 1, opts);
    const p1 = await page.evaluate((o) => {
      const f = document.getElementById('rsearch').getBoundingClientRect(),
        d = document.getElementById('pal-drop').getBoundingClientRect();
      return {
        where: [...document.querySelectorAll(o)].map((b) => b.querySelector('.where').textContent),
        labels: [...document.querySelectorAll('#pal-res .plbl')].map((l) => l.textContent),
        below: d.top >= f.bottom && d.top - f.bottom < 12,
        aligned: Math.abs(d.left - f.left) < 1,
        onScreen: d.right <= innerWidth && d.bottom <= innerHeight,
        glass: getComputedStyle(document.getElementById('pal-drop')).backdropFilter,
      };
    }, opts);
    say(
      'search-finds-unvisited-question',
      p1.where.some((w) => /Project Wingtip · Q1/.test(w)) && p1.labels.join() === 'Questions',
      JSON.stringify(p1),
    );
    say(
      'results-drop-from-the-field',
      p1.below && p1.aligned && p1.onScreen && /blur\(12px\)/.test(p1.glass),
      JSON.stringify(p1),
    );
    await page.keyboard.press('Enter');
    await page.waitForSelector('.det');
    const landed = await page.evaluate(() => ({
      hash: location.hash,
      sel: store.get().ui.selectedQuestion,
      filter: store.get().ui.qaFilter.status,
      det: document.querySelector('.det textarea.qtext').value,
      pal: store.get().ui.palette,
      drop: !!document.getElementById('pal-drop'),
      text: document.getElementById('pal-in').value,
    }));
    say(
      'search-opens-question',
      landed.hash === '#qa-' + other &&
        landed.sel === qid &&
        landed.filter === 'all' &&
        /substation/.test(landed.det) &&
        !landed.pal &&
        !landed.drop &&
        landed.text === '',
      JSON.stringify(landed),
    );

    // results are grouped by type; a type shows its first five and says how many more there are
    await page.evaluate(async (dealId) => {
      const c = store.commandNamed('CreateQuestion');
      for (let i = 1; i <= 7; i++)
        await store.dispatch(c, { dealId, text: `Covenant compliance item ${i}` }, { quiet: true });
    }, other);
    await page.click('#pal-in');
    await page.keyboard.type('covenant');
    await page.waitForFunction((o) => document.querySelectorAll(o).length === 5, opts);
    const g0 = await page.evaluate(
      (o) => ({
        n: document.querySelectorAll(o).length,
        more: document.querySelector('#pal-res .pmore')?.textContent,
        labels: [...document.querySelectorAll('#pal-res .plbl')].map((l) => l.textContent),
      }),
      opts,
    );
    await page.click('#pal-res .pmore');
    await page.waitForFunction((o) => document.querySelectorAll(o).length === 7, opts);
    const g1 = await page.evaluate(
      (o) => ({
        n: document.querySelectorAll(o).length,
        more: !!document.querySelector('#pal-res .pmore'),
        focus: document.activeElement.id,
      }),
      opts,
    );
    const firstFive = g0.n === 5 && g0.more === 'Show 2 More' && g0.labels.join() === 'Questions';
    const all = g1.n === 7 && !g1.more && g1.focus === 'pal-in';
    say('search-groups-and-says-how-many-more', firstFive && all, JSON.stringify({ g0, g1 }));
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    // a cited document opens reading mode at that document; arrows move the selection
    await page.click('#pal-in');
    await page.keyboard.type('.pdf');
    await page.waitForFunction((o) => document.querySelectorAll(o).length >= 1, opts);
    const docs = await page.evaluate(() =>
      [...document.querySelectorAll('#pal-res button')].map((b) => [
        b.firstChild.textContent,
        b.querySelector('.where')?.textContent ?? '',
      ]),
    );
    const onIdx = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('#pal-res button')].findIndex((b) => b.classList.contains('on')),
      );
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(150);
    const sel1 = await onIdx();
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(150);
    const sel0 = await onIdx();
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(150);
    const wrap = await onIdx();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(150);
    say(
      'search-arrows',
      docs.length > 1 && sel1 === 1 && sel0 === 0 && wrap === docs.length - 1 && (await onIdx()) === 0,
      JSON.stringify({ sel1, sel0, wrap, n: docs.length }),
    );
    await page.keyboard.press('Enter');
    await page.waitForSelector('#doc-close', { state: 'attached', timeout: 5000 });
    const reading = await page.evaluate(() => ({
      hash: location.hash,
      doc: store.get().ui.doc,
      name: document.querySelector('#doc-menu')?.textContent || '',
      body: document.body.className,
    }));
    say(
      'search-opens-document',
      /^#finding-/.test(reading.hash) && reading.doc != null && reading.name.includes(docs[0][0]),
      JSON.stringify({ reading, first: docs[0] }),
    );
    // with the rail folded away, Ctrl K brings the same field up beside it, and Escape puts it away
    await page.keyboard.press('Control+k');
    await page.waitForFunction(() => document.activeElement?.id === 'pal-in');
    const fl = await page.evaluate(() => {
      const f = document.getElementById('rsearch');
      const r = f.getBoundingClientRect();
      return {
        float: f.classList.contains('float'),
        inRail: !!f.closest('.rail'),
        fields: document.querySelectorAll('#pal-in').length,
        left: r.left,
        top: r.top,
      };
    });
    await page.keyboard.type('lock');
    await page.waitForFunction((o) => document.querySelectorAll(o).length >= 1, opts);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('pal-in'));
    say(
      'search-floats-beside-a-folded-rail',
      fl.float &&
        !fl.inRail &&
        fl.fields === 1 &&
        fl.left < 120 &&
        fl.top < 40 &&
        (await page.evaluate(() => store.get().ui.doc != null && !store.get().ui.palette)),
      JSON.stringify(fl),
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => store.get().ui.doc == null);
    // Escape hands the cursor back to where it came from
    await page.goto(URL + '#deals');
    await page.waitForSelector('#hask');
    await page.focus('#hask');
    await page.keyboard.press('Control+k');
    await page.waitForFunction(() => document.activeElement?.id === 'pal-in');
    await page.keyboard.press('Escape');
    say(
      'search-escape-returns-focus',
      (await focusId(page)) === 'hask' && !(await page.evaluate(() => store.get().ui.palette)),
      await focusId(page),
    );
    await page.keyboard.press('Control+k');
    await page.waitForFunction(() => document.activeElement?.id === 'pal-in');
    await page.keyboard.type('zzzz-nothing');
    await page
      .waitForFunction(() => /No matches/.test(document.getElementById('pal-res')?.textContent ?? ''), null, {
        timeout: 4000,
      })
      .catch(() => {});
    say('search-no-matches', /No matches/.test(await page.textContent('#pal-res')));
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(100);
    say(
      'ctrl-k-toggles',
      await page.evaluate(
        () =>
          !store.get().ui.palette &&
          document.activeElement?.id !== 'pal-in' &&
          !document.getElementById('pal-drop'),
      ),
    );
    say('no-page-errors-3', page.errors.length === 0, JSON.stringify(page.errors));
    await ctx.close();
  }

  async function overwriteComparisonLayout(page) {
    return page.locator('#im-changes').evaluate((pane) => {
      const bounds = pane.getBoundingClientRect();
      const headerBottom = pane.querySelector('th').getBoundingClientRect().bottom;
      const footerTop = pane.closest('.imdlg').querySelector('.xfoot').getBoundingClientRect().top;
      const visibleBottom = Math.min(bounds.bottom, footerTop);
      const values = [...pane.querySelectorAll('tbody td:nth-child(n+3)')].map((cell) => {
        const text = cell.firstChild;
        const newline = text.textContent.indexOf('\n');
        const range = document.createRange();
        const lineAt = (offset) => {
          range.setStart(text, offset);
          range.setEnd(text, offset + 1);
          return range.getBoundingClientRect().top;
        };
        const keptLineBreak = lineAt(newline + 1) > lineAt(newline - 1);
        range.setStart(text, text.length - 8);
        range.setEnd(text, text.length);
        const end = range.getBoundingClientRect();
        const cellBounds = cell.getBoundingClientRect();
        return {
          value: text.textContent,
          keptLineBreak,
          readable: end.top >= headerBottom && end.bottom <= visibleBottom && end.right <= cellBounds.right,
          widthFits: cell.scrollWidth === cell.clientWidth,
        };
      });
      return { values, scrolled: pane.scrollTop > 0, widthFits: pane.scrollWidth === pane.clientWidth };
    });
  }

  // A merge must show where long responses with the same opening differ (#269).
  const question = 'Confirm the amount and timing of the debt service reserve.';
  const prefix =
    'The reserve uses the next twelve months of scheduled principal and interest in both projections. ' +
    'The amount will be funded from the first disbursement.';
  const now = `${prefix}\nThe approved illustration shows a twelve-month reserve.`;
  const after =
    `${prefix}\nThe revised illustration shows a six-month reserve.\n` +
    'AmendmentAcknowledgmentAndReserveFundingDocumentationReference';
  const mergeFile = file('reserve.csv', `Number,Question,Response\n1,"${question}","${after}"\n`);
  for (const [width, height] of [
    [1280, 736],
    [1024, 640],
  ]) {
    for (const colorScheme of ['light', 'dark']) {
      const { ctx, page } = await fresh({ viewport: { width, height }, colorScheme });
      const dealId = await newDeal(page, 'Import preview');
      await page.goto(URL + '#qa-' + dealId);
      await addQuestion(page, question);
      await page.fill('.det textarea.rtext', now);
      await page.press('.det textarea.rtext', 'Tab');
      await page.waitForFunction(
        (expected) => Object.values(store.get().questions).some((row) => row.response === expected),
        now,
      );

      await page.click('#qa-cols');
      await page.click('#qa-import');
      await page.setInputFiles('#im-file', mergeFile);
      await page.waitForSelector('#im-changes tbody td');
      await page.focus('#im-answered');
      // Bring the comparison above the sticky footer before scrolling inside it.
      await page.keyboard.press('End');
      await page.waitForFunction(() => {
        const dialog = document.querySelector('.imdlg');
        return dialog.scrollTop + dialog.clientHeight >= dialog.scrollHeight - 1;
      });
      await page.keyboard.press('Tab');
      const focused = await focusId(page);
      await page.keyboard.press('End');
      const reachedEnd = await page
        .waitForFunction(
          () => {
            const pane = document.getElementById('im-changes');
            return pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1;
          },
          null,
          { timeout: 5000 },
        )
        .then(
          () => true,
          () => false,
        );

      const layout = await overwriteComparisonLayout(page);
      const exactText = layout.values.map(({ value }) => value).join('|') === [now, after].join('|');
      const valuesFit = layout.values.every(
        ({ keptLineBreak, readable, widthFits }) => keptLineBreak && readable && widthFits,
      );
      const view = `${colorScheme}-${width}x${height}`;
      say(
        `overwrite-values-show-both-endings-with-keyboard-${view}`,
        focused === 'im-changes' &&
          reachedEnd &&
          layout.scrolled &&
          layout.widthFits &&
          exactText &&
          valuesFit,
        JSON.stringify({ focused, ...layout }),
      );
      say(`overwrite-comparison-does-not-write-${view}`, (await qs(page, dealId))[0].response === now);
      await ctx.close();
    }
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
