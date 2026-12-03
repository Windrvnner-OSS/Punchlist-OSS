import { itemDocument } from './checklistFileFormats.mjs';
import { waitForKeptImport } from './savedState.mjs';

export async function checkFirmListReview({ start, bring, general, solar, read, say }) {
  await checkWordingReview(start, say);
  await checkImportAndReplaceDrafts(start, bring, general, solar, read, say);
}

async function openChecklistImport(page) {
  await page.click('#u-menu');
  await page.click('#s-checklist-open');
  await page.click('#fl-import');
}

function wordingMarks(page) {
  return page.evaluate(() => ({
    line: document.querySelector('#cl-line').textContent,
    all: document.querySelector('#cl-reword-all')?.checked,
    reword: [...document.querySelectorAll('[data-reword]:checked')].map((box) => +box.dataset.reword),
    remove: [...document.querySelectorAll('[data-remove]:checked')].map((box) => +box.dataset.remove),
    rows: document.querySelectorAll('[data-reword]').length,
  }));
}

async function checkBulkWording(page, say) {
  const heading = page.getByRole('checkbox', { name: '300 suggestions, select or clear all', exact: true });
  say(
    'Wording has one heading checkbox and it starts unticked',
    (await page.locator('.rv-h input[type=checkbox]').count()) === 1 && !(await heading.isChecked())
  );
  const first = page.locator('[data-reword="0"]');
  const removeFirst = page.locator('[data-remove="0"]');
  await removeFirst.check();
  await heading.press('Space', { timeout: 3000 });
  const all = await wordingMarks(page);
  say(
    'Space selects all 299 eligible wordings with the effective totals',
    all.all && all.reword.length === 299 && !all.reword.includes(0) && (await first.isDisabled()) &&
      all.remove.join() === '0' && all.line === 'Import 2,100 items · 299 reworded · 1 removed',
    all.line
  );
  await removeFirst.uncheck();
  await first.check();
  await removeFirst.check();
  await heading.click();
  const cleared = await wordingMarks(page);
  say(
    'clearing the heading preserves the checked, disabled wording and its removal',
    cleared.all === false && cleared.reword.join() === '0' && (await first.isDisabled()) &&
      cleared.remove.join() === '0' && cleared.line === 'Import 2,100 items · 1 removed',
    cleared.line
  );
  await heading.click();
  const exceptions = [14, 21, 700];
  for (const at of exceptions) await page.locator(`[data-reword="${at}"]`).uncheck();
  const some = await wordingMarks(page);
  say(
    'individual exceptions update the heading and effective totals',
    some.all === false && some.reword.length === 297 && exceptions.every((at) => !some.reword.includes(at)) &&
      some.reword.includes(0) && some.remove.join() === '0' &&
      some.line === 'Import 2,100 items · 296 reworded · 1 removed',
    some.line
  );
}

async function checkWordingReview(start, say) {
  const { ctx, page } = await start();
  await openWordingReview(page);
  await checkWordingRetry(page, say);
  await checkBulkWording(page, say);
  await checkWordingChoicesPersist(page, say);
  await checkWordingRestart(page, say);
  say('no errors on the wording page', page.errors.length === 0, JSON.stringify(page.errors));
  await ctx.close();
}

async function openWordingReview(page) {
  const conditions = [
    'Grid connection agreement caps reinforcement costs',
    'Title report identifies easements for the cable route',
    'Construction budget includes a reserve for equipment delivery delays',
    'Interconnection permit sets out the conditions for energization',
    'Insurance policy covers losses from business interruption',
    'Purchase agreement allocates responsibility for change orders',
  ];
  const shorthand = [
    'LTSA sets minimum availability and scheduled outage allowances',
    'O&M agreement identifies who can approve emergency repairs',
    'IE report validates the construction schedule contingency',
    'Turbine warranty runs for five yrs after commercial operation',
    'Reserve covenant requires coverage of ≥ six months',
  ];
  const rows = Array.from({ length: 2100 }, (_, at) => {
    const requirement = at % 7 ? conditions[(at % 7) - 1] : shorthand[(at / 7) % shorthand.length];
    return `Facility ${at + 1}: ${requirement}`;
  });
  rows[7] += '; the access indemnity is signed';
  rows.push(rows[0]); // offered for removal, with no wording suggestion
  const f = itemDocument('Wording', rows);
  await openChecklistImport(page);
  await page.setInputFiles('#cl-file', f);
  await page.waitForSelector('#cl-next');
  await page.click('[data-layer=broad]');
  await page.evaluate(() => {
    window.__fail = { reword: true };
  });
  await page.click('#cl-next');
  await page.waitForSelector('#cl-go');
}

async function checkWordingRetry(page, say) {
  const failed = await page.evaluate(() => ({
    head: document.querySelector('.rv-h').textContent,
    retry: document.querySelector('#cl-reword-retry')?.textContent ?? '',
    tip: document.querySelector('#cl-reword-retry')?.title ?? '',
    rows: document.querySelectorAll('#cl-rewords .rv-row').length,
  }));
  say(
    'wording that failed says Not asked, with Retry beside it',
    /^Not asked/.test(failed.head) && failed.retry === 'Retry' && failed.tip === 'Ask for them again' &&
      failed.rows === 0,
    JSON.stringify(failed)
  );
  const pairsBefore = await page.evaluate(() => document.querySelectorAll('#cl-pairs .rv-pair').length);
  await page.click('#cl-reword-retry');
  await page.waitForFunction(() => /again$/.test(document.querySelector('#cl-line').textContent));
  const still = await page.evaluate(() => ({
    line: document.querySelector('#cl-line').textContent,
    retry: !!document.querySelector('#cl-reword-retry'),
  }));
  say(
    'Retry while it still fails keeps the review and says so',
    /again$/.test(still.line) && still.retry,
    JSON.stringify(still)
  );
  await page.evaluate(() => {
    window.__fail = {};
  });
  await page.click('#cl-reword-retry');
  await page.waitForSelector('#cl-rewords .rv-row');
  const after = await page.evaluate(() => ({
    head: document.querySelector('.rv-h').textContent,
    rows: document.querySelectorAll('#cl-rewords .rv-row').length,
    checked: document.querySelectorAll('#cl-rewords input:checked').length,
    retry: !!document.querySelector('#cl-reword-retry'),
    pairs: document.querySelectorAll('#cl-pairs .rv-pair').length,
  }));
  const twice = await page.evaluate(() => ({
    reworded: [...document.querySelectorAll('#cl-rewords [data-reword]')]
      .map((x) => +x.dataset.reword)
      .filter((at) => at === 0 || at === 2100),
    removable: !!document.querySelector('#cl-pairs [data-remove="2100"]'),
  }));
  say(
    'Retry that works shows the suggestions unchecked, takes Retry away and leaves the duplicates as they were',
    after.rows === 300 && after.checked === 0 && !after.retry && /^300 suggestions/.test(after.head) &&
      after.pairs === pairsBefore && pairsBefore === 1,
    JSON.stringify(after)
  );
  say(
    'a repeated row is offered for removal, and only its first copy a rewording',
    JSON.stringify(twice.reworded) === '[0]' && twice.removable,
    JSON.stringify(twice)
  );
}

async function checkWordingChoicesPersist(page, say) {
  const before = JSON.stringify(await wordingMarks(page));
  await page.keyboard.press('Escape');
  await page.waitForSelector('.imdlg', { state: 'detached' });
  await openChecklistImport(page);
  await page.waitForSelector('#cl-go');
  say(
    'Escape keeps bulk and individual wording choices',
    JSON.stringify(await wordingMarks(page)) === before
  );
  await page.click('#cl-line ~ .btn:not(.pri)');
  await page.click('#cl-next');
  await page.waitForSelector('#cl-go');
  say(
    'Back and Next keep bulk and individual wording choices',
    JSON.stringify(await wordingMarks(page)) === before
  );
  const { reword, remove } = JSON.parse(before);
  await waitForKeptImport(page, 'checklist', {
    choices: { useReword: reword, remove },
  });
  await page.reload();
  await page.waitForSelector('#ov-details');
  await page.evaluate(() => {
    window.__fail = { reword: true, sameMeaning: true, readList: true };
  }); // nothing may be asked again: a call would fail and show
  await openChecklistImport(page);
  await page.waitForSelector('#cl-go', { timeout: 5000 });
  const afterReload = await wordingMarks(page);
  say(
    'a reload keeps the review and its check marks, asking nothing again',
    JSON.stringify(afterReload) === before && afterReload.line === 'Import 2,100 items · 296 reworded · 1 removed',
    afterReload.line
  );
}

async function checkWordingRestart(page, say) {
  // Back, then start over: asks first, then clears the import, after a reload too
  await page.evaluate(() => {
    window.__fail = {};
  });
  await page.click('#cl-line ~ .btn:not(.pri)');
  await page.waitForSelector('#cl-restart');
  await page.click('#cl-restart');
  await page.waitForSelector('#cl-restart-ask');
  const ask = await page.textContent('#cl-restart-ask [role="alert"]');
  await waitForKeptImport(page, 'checklist', 'present');
  await page.click('#cl-restart-ask-go');
  await page.waitForSelector('#cl-paste');
  await waitForKeptImport(page, 'checklist', null);
  await page.reload();
  await page.waitForSelector('#ov-details');
  await openChecklistImport(page);
  await page.waitForSelector('#cl-paste');
  const fresh = { paste: await page.inputValue('#cl-paste'), next: !!(await page.$('#cl-next')) };
  say(
    'start over asks first and clears the import for good',
    ask === 'Clear this import and start over?' && fresh.paste === '' && !fresh.next,
    JSON.stringify({ ask, fresh })
  );
}

// A kept "Import a list…" never opens in place of the list "Replace…" names, and each comes back on its own
// way in
async function checkImportAndReplaceDrafts(start, bring, general, solar, read, say) {
  const { ctx, page } = await start();
  await bring(page, general, 'broad', '');
  await page.keyboard.press('Escape');
  const lists = async () => {
    await page.click('#u-menu');
    await page.waitForSelector('#s-checklist-open');
    await page.click('#s-checklist-open');
    await page.waitForSelector('#fl-import');
  };
  await lists();
  await page.click('#fl-import');
  await page.setInputFiles('#cl-file', solar);
  await page.waitForSelector('#cl-next');
  await read(page);
  await page.click('[data-layer=technology]');
  await page.fill('#cl-name', 'Solar');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.imdlg', { state: 'detached' });
  await lists();
  await page.click('.fl-row[data-list=""] .linkb');
  await page.waitForSelector('#cl-paste');
  const replace = { file: !!(await page.$('#cl-next')), title: await page.textContent('.imdlg h2') };
  await page.keyboard.press('Escape');
  await lists();
  await page.click('#fl-import');
  await page.waitForSelector('#cl-next');
  const kept = { name: await page.inputValue('#cl-name'), source: await page.textContent('.imfile') };
  say(
    'Replace… opens on its own list, and Import a List… comes back as it was left',
    !replace.file && kept.name === 'Solar' && kept.source.startsWith('Solar checklist.docx'),
    JSON.stringify({ replace, kept })
  );
  say('no errors on the page', page.errors.length === 0, JSON.stringify(page.errors));
  await ctx.close();
}
