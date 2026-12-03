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
  // ---- 1 More menu, columns, export Q&A ------------------------------------------------
  {
    const { ctx, page } = await fresh();
    const dealId = await newDeal(page, 'Export QA');
    await page.goto(URL + '#qa-' + dealId);
    await page.waitForSelector('#qa-add');
    await page.click('#qa-cols');
    await page.waitForSelector('#colmenu');
    say('export-disabled-when-empty', await page.isDisabled('#qa-export'));
    // the spreadsheet is the "Q&A log" in the menu, as in the dialogs it opens (decisions.md, One name per thing)
    const named = await page.evaluate(() =>
      ['qa-import', 'qa-export'].map((id) => document.getElementById(id).textContent),
    );
    say(
      'more-menu-names-the-q&a-log',
      named.join('|') === 'Import Q&A Log…|Export Q&A Log…',
      named.join('|'),
    );
    await page.keyboard.press('Escape');
    await page
      .waitForFunction(() => !document.getElementById('colmenu'), null, { timeout: 2000 })
      .catch(() => {});
    say(
      'menu-escape-returns-focus',
      !(await page.$('#colmenu')) && (await focusId(page)) === 'qa-cols',
      await focusId(page),
    );
    const q1 = await addQuestion(page, 'What is the DSCR covenant?\nAnd the lock-up level?');
    await page.fill('.det input[aria-label="Submitted by"]', 'Lender A');
    await page.press('.det input[aria-label="Submitted by"]', 'Tab');
    await waitForSavedRecord(page, 'question', q1, { askedBy: 'Lender A' });
    await page.fill('.det textarea.rtext', '1.20x & <1.10x> lock-up');
    await page.press('.det textarea.rtext', 'Tab');
    await waitForSavedRecord(page, 'question', q1, { response: '1.20x & <1.10x> lock-up' });
    const q2 = await addQuestion(page, 'Second question');
    await page.fill('.det input[aria-label="Submitted by"]', 'Lender B');
    await page.press('.det input[aria-label="Submitted by"]', 'Tab');
    await waitForSavedRecord(page, 'question', q2, { askedBy: 'Lender B' });

    // columns: hide Priority and Submitted by; survives a reload (a per-user preference)
    await page.click('#qa-cols');
    await page.click('#colmenu [data-col="priority"]');
    await page.click('#colmenu [data-col="askedBy"]');
    const hidden = await page.evaluate(() => ({
      cls: document.querySelector('.md').className,
      pr: !!document.querySelector('.md .li .pr'),
      by: !!document.querySelector('.md .li .by'),
    }));
    await page.reload();
    await page.waitForSelector('.md .li');
    const hiddenAfter = await page.evaluate(() => ({
      cls: document.querySelector('.md').className,
      by: !!document.querySelector('.md .li .by'),
    }));
    say(
      'columns-hide-and-persist',
      /nopr/.test(hidden.cls) &&
        /noby/.test(hidden.cls) &&
        !hidden.pr &&
        !hidden.by &&
        /nopr/.test(hiddenAfter.cls) &&
        !hiddenAfter.by,
      JSON.stringify({ hidden, hiddenAfter }),
    );
    await page.click('#qa-cols');
    await page.click('#colmenu [data-col="priority"]');
    await page.click('#colmenu [data-col="askedBy"]');
    say(
      'columns-show-again',
      await page.evaluate(
        () =>
          !!document.querySelector('.md .li .by') &&
          !/nopr|noby/.test(document.querySelector('.md').className),
      ),
    );

    // export dialog: starts from the list's filter, counts follow the choices
    await page.click('#qa-export');
    await page.waitForSelector('.xdlg');
    const start = await page.evaluate(() => ({
      status: document.querySelector('#x-status .on').textContent,
      count: document.getElementById('x-count').textContent,
      firms: [...document.querySelectorAll('#x-by label')].map((l) => l.textContent),
      focus:
        !!document.activeElement.closest('.xdlg') &&
        !document.activeElement.classList.contains('x') &&
        /INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement.tagName),
      inert: document.getElementById('app').inert,
    }));
    say(
      'export-dialog-opens',
      start.status === 'Open' &&
        start.count === '2 questions' &&
        start.firms.join('|') === 'All firms2|Lender A1|Lender B1' &&
        start.focus === true &&
        start.inert,
      JSON.stringify(start),
    );
    // the status row is named Status, as on the Findings export
    const statusLabel = await page.textContent('#x-status >> xpath=preceding-sibling::div[@class="k"]');
    say('export-status-row-named-status', statusLabel === 'Status', statusLabel);
    // the Submitted by boxes start where the Status control and the Workstream field start, with no sideways scroll
    const edges = await page.evaluate(() => {
      const l = (s) => Math.round(document.querySelector(s).getBoundingClientRect().left);
      const by = document.getElementById('x-by');
      return {
        seg: l('#x-status'),
        ws: l('#x-ws'),
        boxes: [...document.querySelectorAll('#x-by input')].map((i) =>
          Math.round(i.getBoundingClientRect().left),
        ),
        scroll: by.scrollWidth - by.clientWidth,
      };
    });
    say(
      'export-boxes-aligned',
      edges.seg === edges.ws && edges.boxes.every((x) => x === edges.seg) && edges.scroll === 0,
      JSON.stringify(edges),
    );
    await page.click('#x-by label:has-text("Lender B") input');
    say('export-count-follows-firms', (await page.textContent('#x-count')) === '1 question');
    await page.click('#x-status button:has-text("Closed")');
    say(
      'export-empty-disables',
      (await page.textContent('#x-count')) === '0 questions' && (await page.isDisabled('#x-go')),
    );
    await page.click('#x-status button:has-text("All")');
    // a failed save stays in the dialog and can be retried
    await page.evaluate(() => {
      window.__save = store.services.fs.save;
      store.services.fs.save = async () => ({ ok: false, error: { kind: 'failed', message: 'disk' } });
    });
    await page.click('#x-go');
    await page.waitForFunction(() =>
      /Couldn’t build the export/.test(document.getElementById('x-count').textContent),
    );
    say('export-failure-stays', !!(await page.$('.xdlg')) && (await page.textContent('#x-go')) === 'Retry');
    await page.evaluate(() => {
      store.services.fs.save = window.__save;
    });
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#x-go')]);
    const out = path.join(tmp, 'qa.csv');
    await dl.saveAs(out);
    await page.waitForFunction(() => !document.querySelector('.xdlg'));
    const rows = readCsvFile(out);
    const toast = await page.textContent('#toast');
    say(
      'export-file',
      dl.suggestedFilename() === 'Project Export QA Q&A log - Lender A.csv' &&
        rows.length === 2 &&
        rows[1][0] === '1' &&
        rows[1][3] === 'Lender A' &&
        rows[1][4] === 'What is the DSCR covenant?\nAnd the lock-up level?' &&
        rows[1][7] === '1.20x & <1.10x> lock-up' &&
        rows[1][6] === 'Open' &&
        /Exported 1 question to Excel/.test(toast),
      JSON.stringify({ name: dl.suggestedFilename(), rows, toast }),
    );
    say('export-changes-nothing', (await qs(page, dealId)).map((q) => q.status).join() === 'open,open');
    say('export-returns-focus-to-more', (await focusId(page)) === 'qa-cols', await focusId(page));

    // ---- import the exported file back: nothing differs ------------------------------
    await page.click('#qa-cols');
    await page.click('#qa-import');
    await page.waitForSelector('.imdlg');
    await page.setInputFiles('#im-file', out);
    await page.waitForSelector('.immap');
    const map = await page.evaluate(() =>
      Object.fromEntries(
        [...document.querySelectorAll('.immap select')].map((s) => [
          s.dataset.immap,
          s.options[s.selectedIndex].textContent,
        ]),
      ),
    );
    say(
      'import-mapping-suggested',
      map.n === '#' &&
        map.text === 'Question' &&
        map.askedBy === 'Submitted by' &&
        map.received === 'Received' &&
        map.workstream === 'Workstream' &&
        map.response === 'Response' &&
        map.responded === 'Date',
      JSON.stringify(map),
    );
    say(
      'import-counts-roundtrip',
      /Import 1 question · 0 new · 0 existing will change/.test(await page.textContent('#im-line')),
      await page.textContent('#im-line'),
    );
    await page.click('#im-go');
    await page.waitForFunction(() => !document.querySelector('.imdlg'));
    say(
      'import-roundtrip-noop',
      /Nothing in the file differs/.test(await page.textContent('#toast')) &&
        !(await page.$('#toast .tundo')),
      await page.textContent('#toast'),
    );

    // ---- import a real file: merge, new rows, status only from the Status column, a bad date, Undo ----
    const csv = file(
      'log.csv',
      '\ufeffNumber,Question,Submitted by,Received,Response,Status,Priority\n' +
        '1,"What is the DSCR covenant?\nAnd the lock-up level?",Lender A,11/02/2026,Updated response,,High\n' +
        ',New with a response,Lender C,"Feb 31, 2026",Has a response,,urgent\n' +
        '7,Closed on arrival,Lender C,2026-11-03,,Closed,Low\n,,,,,,\n',
    );
    await page.click('#qa-cols');
    await page.click('#qa-import');
    await page.waitForSelector('.imdlg');
    await page.setInputFiles('#im-file', csv);
    await page.waitForSelector('.immap');
    const step2 = await page.evaluate(() => ({
      file: document.querySelector('.imfile').textContent,
      line: document.getElementById('im-line').textContent,
      head: [...document.querySelectorAll('.imprev:not(.imchg) th')].map((x) => x.textContent),
      first: [...document.querySelectorAll('.imprev:not(.imchg) tbody tr:first-child td')].map(
        (x) => x.textContent,
      ),
      second: [...document.querySelectorAll('.imprev:not(.imchg) tbody tr:nth-child(2) td')].map(
        (x) => x.textContent,
      ),
      rows: document.querySelectorAll('.imprev:not(.imchg) tbody tr').length,
      changes: [...document.querySelectorAll('#im-changes tbody tr')].map((r) =>
        [...r.children].map((c) => c.textContent),
      ),
    }));
    say(
      'import-preview',
      /log\.csv · 3 rows/.test(step2.file) &&
        step2.rows === 3 &&
        step2.first[2] === 'Nov 2' &&
        step2.second[2] === '—' &&
        /Import 3 questions · 2 new · 1 existing will change · 1 date not read · 1 value not recognized/.test(
          step2.line,
        ),
      JSON.stringify(step2),
    );
    // which they are, on hover and to a screen reader
    await page.hover('#im-line');
    await page.waitForSelector('.tip');
    const which = {
      tip: await page.textContent('.tip'),
      sr: await page.getAttribute('#im-line', 'aria-description'),
    };
    say(
      'import-names-what-it-did-not-read',
      which.tip === 'Row 3 Priority: urgent · Row 3 Received: Feb 31, 2026' && which.sr === which.tip,
      JSON.stringify(which),
    );
    await page.mouse.move(5, 5);
    // before anything is written: which question a merge overwrites, field by field, now and after
    say(
      'import-shows-what-it-overwrites',
      step2.changes.length >= 2 &&
        step2.changes.every((c) => c[0] === '1') &&
        !step2.changes.some((c) => c[1] === 'Question') &&
        step2.changes.some((c) => c[1] === 'Response' && c[3] === 'Updated response'),
      JSON.stringify(step2.changes),
    );
    await page.click('[data-immode="append"]');
    // the file's first row repeats a question, so an Append leaves it out and lists it (#1676)
    const appendLine = await page.textContent('#im-line');
    const appendCounts = /Import 3 questions · 2 new · 1 row already there left out · 1 date/.test(
      appendLine,
    );
    const noChanges = !(await page.$('#im-changes'));
    say('import-append-counts', appendCounts && noChanges && !!(await page.$('#im-duplicates')), appendLine);
    await page.click('[data-immode="merge"]');
    await page.selectOption('.immap select[data-immap="text"]', '');
    say(
      'import-needs-question-column',
      /Choose the question column/.test(await page.textContent('#im-line')) &&
        (await page.isDisabled('#im-go')),
    );
    await page.selectOption('.immap select[data-immap="text"]', '1');
    const beforeImport = await qs(page, dealId);
    const questionIds = () => page.evaluate((id) => Object.fromEntries(
      Object.values(store.get().questions).filter((question) => question.dealId === id)
        .map((question) => [question.n, question.id]),
    ), dealId);
    const originalIds = await questionIds();
    await page.click('#im-go');
    await page.waitForFunction(() => !document.querySelector('.imdlg'));
    const after = await qs(page, dealId);
    const t2 = await page.textContent('#toast');
    const updated =
      after[0].text === 'What is the DSCR covenant?\nAnd the lock-up level?' &&
      after[0].response === 'Updated response' &&
      after[0].received === '2026-11-02' &&
      after[0].status === 'open';
    const added =
      after[2].n === 3 &&
      after[2].response === 'Has a response' &&
      after[2].status === 'open' &&
      after[2].received === '' &&
      after[3].n === 7 &&
      after[3].status === 'closed';
    say(
      'import-applied',
      after.length === 4 && updated && added && /Imported · 2 new · 1 updated/.test(t2),
      JSON.stringify({ after, t2 }),
    );
    const importedIds = await questionIds();
    await page.click('#toast .tundo');
    await Promise.all([
      ...beforeImport.map((fields) => waitForSavedRecord(page, 'question', originalIds[fields.n], fields)),
      ...Object.keys(importedIds).filter((number) => !originalIds[number])
        .map((number) => waitForSavedRecord(page, 'question', importedIds[number], null)),
    ]);
    await page.waitForFunction((n) => Object.values(store.get().questions).length === n, beforeImport.length);
    say(
      'import-undo',
      JSON.stringify(await qs(page, dealId)) === JSON.stringify(beforeImport),
      JSON.stringify(await qs(page, dealId)),
    );
    await page.reload();
    await page.waitForSelector('.md .li');
    say(
      'import-undo-survives-reload',
      JSON.stringify(await qs(page, dealId)) === JSON.stringify(beforeImport),
    );

    // ---- failures stay in the dialog and change nothing --------------------------------
    await page.click('#qa-cols');
    await page.click('#qa-import');
    await page.waitForSelector('.imdlg');
    await page.setInputFiles('#im-file', file('broken.xlsx', Buffer.from([1, 2, 3, 4, 5])));
    await page.waitForSelector('#im-error');
    say(
      'import-unreadable-file',
      /Could not read broken\.xlsx/.test(await page.textContent('#im-error')) && !(await page.$('.immap')),
      await page.textContent('#im-error'),
    );
    await page.setInputFiles(
      '#im-file',
      file('rule.csv', 'Number,Question,Status\n20,Fine,Open\n21,Answered without a response,Answered\n'),
    );
    await page.waitForSelector('.immap');
    // a row that breaks a rule is reported before anything is imported, and Import stays off
    await page.waitForFunction(() =>
      /Can’t import this file/.test(document.getElementById('im-line').textContent),
    );
    say(
      'import-rule-failure-atomic',
      /Row 3/.test(await page.textContent('#im-line')) &&
        (await page.isDisabled('#im-go')) &&
        !!(await page.$('.imdlg')) &&
        (await qs(page, dealId)).length === beforeImport.length,
      await page.textContent('#im-line'),
    );
    // storage full: the whole import is refused, the dialog stays, and it works once there is room
    await page.click('#im-back');
    await page.setInputFiles('#im-file', csv);
    await page.waitForSelector('.immap');
    await page.evaluate(() => {
      let i = 0;
      for (const size of [262144, 16384, 512]) {
        for (;;) {
          try {
            localStorage.setItem('qaQuotaFixture' + i++, 'x'.repeat(size));
          } catch {
            break;
          }
        }
      }
    });
    // what the change files hold: an import refused for want of room writes nothing to them
    const stored = () =>
      page.evaluate(() =>
        Object.keys(localStorage)
          .filter((k) => k.startsWith('dil/2/shared/'))
          .reduce((n, k) => n + localStorage.getItem(k).length, 0),
      );
    const storedBefore = await stored();
    await page.click('#im-go');
    await page.waitForFunction(() => /Couldn’t import/.test(document.getElementById('im-line').textContent));
    const full = {
      n: (await qs(page, dealId)).length,
      stored: await stored(),
      storedBefore,
      footer: await page.textContent('#im-line'),
      notices: await page.locator('.toasts .toast').allTextContents(),
    };
    const onlyFormReportsFailure =
      /The disk is full/.test(full.footer) &&
      !full.notices.some((notice) => /storage is full|Couldn’t save/i.test(notice));
    say(
      'import-storage-full-atomic',
      full.n === beforeImport.length &&
        full.stored === storedBefore &&
        storedBefore > 0 &&
        onlyFormReportsFailure,
      JSON.stringify(full),
    );
    await page.evaluate(() => {
      for (const k of Object.keys(localStorage))
        if (k.startsWith('qaQuotaFixture')) localStorage.removeItem(k);
    });
    await page.click('#im-go');
    await page.waitForFunction(() => !document.querySelector('.imdlg'));
    say('import-after-room', (await qs(page, dealId)).length === 4);

    // a second tab sees the import
    const page2 = await ctx.newPage();
    await page2.goto(URL + '#qa-' + dealId);
    await page2.waitForSelector('.md .li');
    await page2.click('.seg button:has-text("All")');
    const before2 = await page2.evaluate(() => document.querySelectorAll('.md .li').length);
    await page.click('#qa-cols');
    await page.click('#qa-import');
    await page.setInputFiles('#im-file', file('more.csv', 'Question\nFrom the other tab\n'));
    await page.waitForSelector('.immap');
    await page.click('#im-go');
    await page.waitForFunction(() => !document.querySelector('.imdlg'));
    await page2
      .waitForFunction((n) => document.querySelectorAll('.md .li').length === n + 1, before2, {
        timeout: 5000,
      })
      .catch(() => {});
    say(
      'import-seen-in-second-tab',
      (await page2.evaluate(() => document.querySelectorAll('.md .li').length)) === before2 + 1,
    );
    say('no-page-errors-1', page.errors.length === 0 && true, JSON.stringify(page.errors));
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
