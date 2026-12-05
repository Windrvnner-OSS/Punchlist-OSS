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
const { tmp } = transferFiles();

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
      ['qa-export'].map((id) => document.getElementById(id).textContent),
    );
    say(
      'more-menu-names-the-q&a-log',
      named.join('|') === 'Export Q&A Log…',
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

    say('no-page-errors-1', page.errors.length === 0 && true, JSON.stringify(page.errors));
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
