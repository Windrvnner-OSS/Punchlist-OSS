import { waitForKeptImport } from './savedState.mjs';
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { fresh as openPage, newDeal, qs, transferFiles, URL } from './transferSetup.mjs';
import { portfolioQuestions } from '../fixtures/portfolioQuestions.ts';
import fs from 'node:fs';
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
  // A complete, scrollable overwrite preview for a deal-scale merge (#272).
  {
    const { ctx, page } = await fresh();
    const dealId = await newDeal(page, 'Import review');
    await page.goto(`${URL}#qa-${dealId}`);
    const count = 2_000;
    const questions = portfolioQuestions().slice(0, count);
    const before = 'Approval is pending.';
    const after = 'Approval is complete.';
    async function openCsv(page, response) {
      const rows = questions.map(
        (question, index) => `${index + 1},"${question.replaceAll('"', '""')}",${response}`,
      );
      const csv = file('merge-review.csv', ['Number,Question,Response', ...rows].join('\n'));
      await page.click('#qa-cols');
      await page.click('#qa-import');
      await page.setInputFiles('#im-file', csv);
      await page.waitForSelector('.immap');
    }
    await openCsv(page, before);
    await page.click('#im-go');
    await page.waitForSelector('.imdlg', { state: 'detached' });
    const storageState = await ctx.storageState();
    await ctx.close();

    function readPreview(pane, { before, after }) {
      const rows = [...pane.querySelectorAll('tbody tr')];
      const allPairsMatch = rows.every((row, index) => {
        const cells = [...row.cells].map((cell) => cell.textContent);
        return cells.join('|') === [String(index + 1), 'Response', before, after].join('|');
      });
      const last = rows.at(-1);
      const frame = pane.getBoundingClientRect();
      const row = last.getBoundingClientRect();
      const cellsExposed = [...last.cells].every((cell) => {
        const rect = cell.getBoundingClientRect();
        return cell.contains(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        );
      });
      const lastVisible =
        pane.scrollTop > 0 && row.top >= frame.top && row.bottom <= frame.bottom && cellsExposed;
      return {
        rows: rows.length,
        allPairsMatch,
        lastVisible,
        theme: document.documentElement.dataset.theme,
      };
    }

    async function checkPreview(colorScheme, width, height) {
      const label = `${colorScheme}-${width}x${height}`;
      const context = await browser.newContext({ colorScheme, viewport: { width, height }, storageState });
      try {
        const review = await context.newPage();
        await review.goto(`${URL}#qa-${dealId}`);
        await openCsv(review, after);
        const table = review.locator('#im-changes');
        await table.waitFor();
        await table.locator('tbody tr').last().scrollIntoViewIfNeeded();

        const preview = await table.evaluate(readPreview, { before, after });
        say(
          `merge-previews-every-overwrite-${label}`,
          preview.rows === count &&
            preview.allPairsMatch &&
            preview.lastVisible &&
            preview.theme === colorScheme,
          JSON.stringify(preview),
        );

        const importReachable = await review
          .locator('#im-go')
          .click({ trial: true, timeout: 3_000 })
          .then(
            () => true,
            () => false,
          );
        say(`merge-import-stays-reachable-${label}`, importReachable);
        const saved = await qs(review, dealId);
        say(
          `merge-preview-leaves-responses-unchanged-${label}`,
          saved.length === count && saved.every((question) => question.response === before),
        );
      } finally {
        await context.close();
      }
    }

    for (const theme of ['dark', 'light']) {
      await checkPreview(theme, 1280, 736);
      await checkPreview(theme, 1024, 640);
    }
  }

  // Rows that match no question exactly are suggested one to slot in as; nothing is applied until it is accepted.
  {
    const { ctx, page } = await fresh();
    const dealId = await newDeal(page, 'Could match');
    await page.goto(`${URL}#qa-${dealId}`);
    const questions = portfolioQuestions().slice(0, 2_000);
    const csvRow = (q, i) => `${i + 1},"${q.replaceAll('"', '""')}",Answer ${i + 1}`;
    const csvOf = (rows) =>
      file('could-match.csv', ['Number,Question,Response', ...rows.map(csvRow)].join('\n'));
    const open = async (target, path) => {
      await target.click('#qa-cols');
      await target.click('#qa-import');
      await target.setInputFiles('#im-file', path);
      await target.waitForSelector('.immap');
    };
    await open(page, csvOf(questions));
    await page.click('#im-go');
    await page.waitForSelector('.imdlg', { state: 'detached' });
    const storageState = await ctx.storageState();
    await ctx.close();
    const SHOWN = 8;
    const reworded = questions.map((q, i) => (i < SHOWN ? q.toLowerCase().replace(/[?.]+$/, '') : q));
    const shots = path.join(tmp, 'could-match');
    fs.mkdirSync(shots, { recursive: true });
    const shapes = [
      ['dark', 1280, 736],
      ['light', 1280, 736],
      ['dark', 1024, 640],
      ['light', 1024, 640],
    ];
    for (const [scheme, width, height] of shapes) {
      const label = `${scheme}-${width}x${height}`;
      const context = await browser.newContext({
        colorScheme: scheme,
        viewport: { width, height },
        storageState,
      });
      try {
        const review = await context.newPage();
        review.errors = [];
        review.on('pageerror', (e) => review.errors.push(e.message));
        await review.goto(`${URL}#qa-${dealId}`);
        await open(review, csvOf(reworded));
        await review.waitForSelector('#im-suggest');
        const found = await review.evaluate(() => ({
          rows: document.querySelectorAll('#im-suggest tbody tr').length,
          line: document.getElementById('im-line').textContent,
          buttons: document.querySelectorAll('#im-suggest [data-accept]').length,
        }));
        const listsEach =
          found.rows === SHOWN && found.buttons === SHOWN && new RegExp(`${SHOWN} new`).test(found.line);
        say(`could-match-lists-each-row-${label}`, listsEach, JSON.stringify(found));
        await review.locator('#im-suggest').scrollIntoViewIfNeeded();
        await review.screenshot({ path: path.join(shots, `${label}.png`) });
        const geometry = await review.evaluate(() => {
          const pane = document.getElementById('im-suggest');
          const frame = pane.getBoundingClientRect();
          const dlg = document.querySelector('.imdlg').getBoundingClientRect();
          return {
            inside: frame.left >= dlg.left && frame.right <= dlg.right,
            overflowX: pane.scrollWidth > pane.clientWidth + 1,
            goInView: document.getElementById('im-go').getBoundingClientRect().bottom <= window.innerHeight,
          };
        });
        say(`could-match-fits-${label}`, geometry.inside && geometry.goInView, JSON.stringify(geometry));
        await review.click('#im-suggest [data-accept]');
        const after = await review.evaluate(() => ({
          rows: document.querySelectorAll('#im-suggest tbody tr').length,
          line: document.getElementById('im-line').textContent,
        }));
        const oneAccepted =
          after.rows === SHOWN - 1 &&
          new RegExp(`${SHOWN - 1} new · 1 existing will change`).test(after.line);
        say(`could-match-accept-${label}`, oneAccepted, JSON.stringify(after));
        if (label === 'dark-1280x736') {
          await review.click('.imdlg .xfoot, .imdlg');
          await review.keyboard.press('Escape');
          await review.waitForTimeout(300);
          if (await review.$('.imdlg')) await review.click('#im-close, [aria-label=Close]').catch(() => {});
          await review.click('#qa-cols');
          await review.click('#qa-import');
          await review.waitForSelector('.immap');
          const kept = await review.evaluate(() => document.querySelectorAll('#im-suggest tbody tr').length);
          say('could-match-accepted-is-kept-when-reopened', kept === SHOWN - 1, String(kept));
          await review.click('#im-go');
          await review.waitForSelector('.imdlg', { state: 'detached' });
          const saved = await qs(review, dealId);
          const addsOnlyUnaccepted = saved.length === 2_000 + SHOWN - 1 && saved[0].text === reworded[0];
          say(
            'could-match-import-adds-only-the-unaccepted',
            addsOnlyUnaccepted,
            JSON.stringify({ n: saved.length, first: saved[0].text }),
          );
        }
        say(`could-match-no-page-errors-${label}`, review.errors.length === 0, JSON.stringify(review.errors));
      } finally {
        await context.close();
      }
    }
    console.log('screenshots in', shots);
  }

  // Interrupt a real journaled import before its rows land, then recover it by keyboard.
  {
    const { ctx, page } = await fresh();
    const dealId = await newDeal(page, 'Import Recovery');
    await page.goto(URL + '#qa-' + dealId);
    await page.click('#qa-cols');
    await page.click('#qa-import');
    await page.setInputFiles(
      '#im-file',
      file('recovery.csv', 'Question\nProvide the signed escrow agreement\n'),
    );
    await page.waitForSelector('#im-go');
    await page.evaluate(() => {
      const repo = store.services.repo;
      const transaction = repo.transaction.bind(repo);
      repo.transaction = (tx) =>
        tx.writes.some((write) => write.kind === 'question')
          ? new Promise(() => {
              window.importWriteHeld = true;
            })
          : transaction(tx);
    });
    await page.click('#im-go');
    await page.waitForFunction(() => window.importWriteHeld);
    await waitForKeptImport(page, `qa:${dealId}`, {
      submission: { 'table.name': 'recovery.csv' },
    });
    await page.reload();
    const retry = page.locator('.intop .tundo').getByText('Retry', { exact: true });
    await retry.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#im-go');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.imdlg', { state: 'detached' });
    const focused = await retry.evaluate((button) => document.activeElement === button);
    say('interrupted-import-escape-returns-to-retry', focused && (await qs(page, dealId)).length === 0);
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
