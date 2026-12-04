import { waitForKeptImport } from './savedState.mjs';
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { dealOnFindings, open as openPage, URL } from './lostworkSetup.mjs';

const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, note);
};
const browser = await launchChrome();
openOnFindings(browser);
const open = () => openPage(browser);

try {
  {
    // the Q&A import is kept on this PC as it was left. Escape, the ×, a reload or "change" lose nothing: opening it
    // again picks it up, the column choices included. Only "start over", which asks first, or the import itself
    // lets it go
    const { ctx, page } = await open();
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Mapping');
    await page.click('#nd-create');
    await page.waitForSelector('.dtabs');
    const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    // a deal-scale log: 2,000 questions with the usual columns
    const lines = ['Number,Question,Submitted by,Received,Workstream,Response'];
    for (let i = 1; i <= 2000; i++) {
      const day = String((i % 28) + 1).padStart(2, '0');
      const workstream = ['Legal', 'Commercial', 'Financial', 'Technical'][i % 4];
      const question = `Question ${i}: provide the schedule of lease obligations, part ${i}`;
      lines.push(`${i},"${question}",Lender ${'ABCD'[i % 4]},2026-11-${day},${workstream},`);
    }
    const file = { name: 'log-2000.csv', mimeType: 'text/csv', buffer: Buffer.from(lines.join('\n')) };
    const openImport = async () => {
      await page.click('#qa-cols');
      await page.click('#qa-import');
      await page.waitForSelector('.imdlg');
    };
    await openImport();
    await page.setInputFiles('#im-file', file);
    await page.waitForSelector('.immap');
    // the person changes the mapping by hand, and picks Append
    await page.selectOption('[data-immap="workstream"]', '');
    await page.selectOption('[data-immap="askedBy"]', '');
    await page.click('[data-immode="append"]');
    const state = () =>
      page.evaluate(() => ({
        map: Object.fromEntries(
          [...document.querySelectorAll('.immap select')].map((s) => [s.dataset.immap, s.value]),
        ),
        mode: document.querySelector('[data-immode].on')?.dataset.immode,
        file: document.querySelector('.imfile')?.textContent,
      }));
    const before = await state();
    const r = {};
    // a press on the backdrop never closes a dialog
    await page.mouse.click(8, 400);
    await page.waitForTimeout(200);
    r.outside = !!(await page.$('#im-go'));
    // Escape closes at once, asking nothing, and the import comes back as it was left
    await page.keyboard.press('Escape');
    r.escCloses = await page.waitForSelector('.imdlg', { state: 'detached', timeout: 2000 }).then(
      () => true,
      () => false,
    );
    await openImport();
    await page.waitForSelector('.immap');
    r.afterEsc = JSON.stringify(await state()) === JSON.stringify(before);
    await page.click('.imdlg .shead .x');
    await page.waitForSelector('.imdlg', { state: 'detached' });
    await openImport();
    await page.waitForSelector('.immap');
    r.afterX = JSON.stringify(await state()) === JSON.stringify(before);
    say(
      'closing the Q&A import keeps it: Escape and the × close at once, and opening it again '
        + 'shows the mapping as left',
      r.outside && r.escCloses && r.afterEsc && r.afterX && /2,000 rows/.test(before.file),
      JSON.stringify({ r, before }),
    );
    // The automatic write refuses once. Cached pagehide must retry it during the event.
    await page.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      window.importCheckpointAttempts = 0;
      window.restoreImportTransaction = () => { IDBDatabase.prototype.transaction = transaction; };
      IDBDatabase.prototype.transaction = function (...args) {
        if (this.name === 'dil-kept-imports' && args[1] === 'readwrite' && ++window.importCheckpointAttempts === 1) {
          throw new DOMException('Test write refusal', 'QuotaExceededError');
        }
        return transaction.apply(this, args);
      };
    });
    await page.selectOption('[data-immap="priority"]', '1');
    await page.waitForFunction(() => window.importCheckpointAttempts > 0);
    const startedAtHide = await page.evaluate(() => {
      try {
        const before = window.importCheckpointAttempts;
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        return before === 1 && window.importCheckpointAttempts === 2;
      } finally {
        window.restoreImportTransaction();
      }
    });
    say('cached pagehide starts the import checkpoint in the event', startedAtHide);
    // Keep the remaining regression checks useful when the checkpoint assertion fails.
    if (!startedAtHide) {
      await page.selectOption('[data-immap="priority"]', '');
      await page.selectOption('[data-immap="priority"]', '1');
    }
    const changed = await state();
    await waitForKeptImport(page, `qa:${id}`, { choices: { 'mapping.priority': 1 } });
    await page.reload();
    await page.waitForSelector('#qa-add');
    await openImport();
    r.reloaded = await page.waitForSelector('.immap', { timeout: 5000 }).then(
      () => true,
      () => false,
    );
    r.afterReload = r.reloaded && JSON.stringify(await state()) === JSON.stringify(changed);
    say(
      'a reload keeps the Q&A import, the change made just before it included',
      r.afterReload,
      JSON.stringify({ changed, now: r.reloaded ? await state() : null }),
    );
    // "change" goes back to the file, and loses nothing until another file is read in its place
    await page.click('#im-back');
    await page.waitForSelector('#im-file', { state: 'attached' });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.imdlg', { state: 'detached' });
    await openImport();
    r.afterChange = await page.waitForSelector('.immap', { timeout: 2000 }).then(
      async () => JSON.stringify(await state()) === JSON.stringify(changed),
      () => false,
    );
    say('change, then closing, keeps the import as it was', r.afterChange);
    // start over asks first, in the footer; Keep going keeps everything and hands the focus back
    await page.click('#im-restart');
    await page.waitForSelector('#im-restart-ask');
    await page
      .waitForFunction(() => document.activeElement?.textContent === 'Keep Going', null, { timeout: 2000 })
      .catch(() => {});
    r.ask = {
      text: await page.textContent('#im-restart-ask [role="alert"]'),
      go: await page.textContent('#im-restart-ask-go'),
      focus: await page.evaluate(() => document.activeElement?.textContent),
      noImport: !(await page.$('#im-go')),
    };
    await page.click('#im-restart-ask button:has-text("Keep going")');
    await page.waitForSelector('#im-go');
    r.focusBack = await page
      .waitForFunction(() => document.activeElement?.id === 'im-restart', null, { timeout: 2000 })
      .then(
        () => true,
        () => false,
      );
    r.keptByKeepGoing = JSON.stringify(await state()) === JSON.stringify(changed);
    say(
      'start over asks first, and Keep Going keeps the import',
      r.ask.text === 'Clear this import and start over?' &&
        r.ask.go === 'Start Over' &&
        r.ask.focus === 'Keep Going' &&
        r.ask.noImport &&
        r.focusBack &&
        r.keptByKeepGoing,
      JSON.stringify(r.ask),
    );
    // Start over clears it: the file step, and it stays clear after closing and after a reload
    await waitForKeptImport(page, `qa:${id}`, 'present');
    await page.click('#im-restart');
    await page.click('#im-restart-ask-go');
    r.cleared = await page.waitForSelector('#im-drop', { timeout: 2000 }).then(
      () => true,
      () => false,
    );
    await page.keyboard.press('Escape');
    await page.waitForSelector('.imdlg', { state: 'detached' });
    await openImport();
    r.clearOnOpen = !!(await page.$('#im-drop'));
    await page.keyboard.press('Escape');
    await waitForKeptImport(page, `qa:${id}`, null);
    await page.reload();
    await page.waitForSelector('#qa-add');
    await openImport();
    await page.waitForTimeout(300);
    r.clearAfterReload = !!(await page.$('#im-drop'));
    say(
      'Start over clears the import, for good',
      r.cleared && r.clearOnOpen && r.clearAfterReload,
      JSON.stringify(r),
    );
    // an import that goes through lets go of what was kept: opening Import again starts afresh, and nothing is
    // imported twice
    await page.setInputFiles('#im-file', file);
    await page.waitForSelector('.immap');
    await waitForKeptImport(page, `qa:${id}`, 'present');
    await page.click('#im-go');
    await page.waitForSelector('.imdlg', { state: 'detached', timeout: 30000 });
    const n = await page.evaluate(
      (d) => Object.values(store.get().questions).filter((q) => q.dealId === d).length,
      id,
    );
    await openImport();
    await waitForKeptImport(page, `qa:${id}`, null);
    r.freshAfterImport = !!(await page.$('#im-drop'));
    await page.keyboard.press('Escape');
    await page.reload();
    await page.waitForSelector('#qa-add');
    await openImport();
    await page.waitForTimeout(300);
    r.freshAfterReload = !!(await page.$('#im-drop'));
    say(
      'an import done is not kept',
      n === 2000 && r.freshAfterImport && r.freshAfterReload,
      JSON.stringify({ n, r }),
    );
    // each deal keeps its own import
    await page.setInputFiles('#im-file', file);
    await page.waitForSelector('.immap');
    await waitForKeptImport(page, `qa:${id}`, { table: { name: file.name } });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.imdlg', { state: 'detached' });
    await page.evaluate(() => store.ui({ newDeal: { name: '', folders: [], error: '', busy: false } }));
    await page.fill('#nd-name', 'Other');
    await page.click('#nd-create');
    await page.waitForSelector('#nd-create', { state: 'detached' });
    const other = await page.evaluate((d) => Object.values(store.get().deals).find((x) => x.id !== d).id, id);
    await page.goto(URL + '#qa-' + other);
    await page.waitForSelector('#qa-add');
    await openImport();
    await page.waitForTimeout(300);
    r.otherFresh = !!(await page.$('#im-drop'));
    await page.keyboard.press('Escape');
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await openImport();
    r.ownKept = await page.waitForSelector('.immap', { timeout: 2000 }).then(
      () => true,
      () => false,
    );
    say('each deal keeps its own Q&A import', r.otherFresh && r.ownKept, JSON.stringify(r));
    say('no page errors', !page.errors.length, JSON.stringify(page.errors));
    await ctx.close();
  }

  {
    // a kept import this build cannot use opens as a new import rather than not at all; a failed import keeps
    // the check marks as they were when it failed, and they are not open to change while it runs
    const { ctx, page } = await open();
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Broken');
    await page.click('#nd-create');
    await page.waitForSelector('.dtabs');
    const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
    const title = 'Change of control definition omits the sponsor fund vehicles';
    const body = ['Change of control definition', 'Omits the sponsor fund vehicles'];
    await page.evaluate(
      async ({ dealId, title, body }) => {
        await store.dispatch(
          store.commandNamed('CreateFinding'),
          { dealId, title, workstream: 'Legal', body },
          { quiet: true },
        );
      },
      { dealId: id, title, body },
    );
    // stored values of a shape this build does not read: a table with no sheets, points with no words
    await page.evaluate(
      (d) =>
        new Promise((done) => {
          const r = indexedDB.open('dil-kept-imports', 1);
          r.onsuccess = () => {
            const tx = r.result.transaction('parts', 'readwrite');
            const os = tx.objectStore('parts');
            os.put({ rows: [], columns: [], bytes: new Uint8Array(1), name: 'x.csv' }, [`qa:${d}`, 'table']);
            os.put({ mapping: {}, mode: 'merge' }, [`qa:${d}`, 'choices']);
            os.put({ doc: { doc: 'list.pdf', docId: 'x' }, points: [{}] }, [`issues:${d}`, 'list']);
            os.put(new Set(), [`issues:${d}`, 'kept']);
            tx.oncomplete = done;
          };
        }),
      id,
    );
    await page.reload();
    await page.waitForSelector('.dtabs');
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.click('#qa-cols');
    await page.click('#qa-import');
    const qa = await page.waitForSelector('#im-drop', { timeout: 3000 }).then(
      () => true,
      () => false,
    );
    await page.keyboard.press('Escape');
    await page.goto(URL + '#deal-' + id);
    await page.waitForSelector('#f-more');
    await page.click('#f-more');
    await page.click('#f-import');
    const il = await page.waitForSelector('#il-drop', { timeout: 3000 }).then(
      () => true,
      () => false,
    );
    say(
      'a kept import this build cannot use opens as a new import',
      qa && il && !page.errors.length,
      JSON.stringify({ qa, il, errors: page.errors }),
    );
    // #171: an import compares the whole finding, including its later paragraphs.
    await page.evaluate((title) => {
      const ai = store.services.ai;
      const issuesList = ai.issuesList.bind(ai);
      ai.issuesList = (input) => {
        window.__findingTextSent = input.findings.find((finding) => finding.title === title)?.text;
        return issuesList(input);
      };
    }, title);
    const list = `Comments\n1. ${title}\n2. Fees letter is not yet agreed`;
    await page.setInputFiles('#il-file', {
      name: 'Lender counsel comments.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(list),
    });
    await page.waitForSelector('#il-raised');
    const sent = await page.evaluate(() => window.__findingTextSent);
    say('#171 an issues-list import sends every paragraph of a finding', sent === body.join('\n\n'), sent);
    // a failed import keeps the check marks as they then are, across a reload
    await page.click('#il-raised .keep input');
    await page.evaluate(() => {
      const was = store.dispatch.bind(store);
      store.dispatch = async (c, ...a) => {
        if (c === store.commandNamed('ImportIssuesList')) {
          await new Promise((r) => setTimeout(r, 800));
          return { ok: false, error: { kind: 'failed', message: 'the folder could not be written' } };
        }
        return was(c, ...a);
      };
    });
    await page.click('#il-go');
    await page.waitForSelector('#il-raised .keep input:disabled', { timeout: 2000 }).catch(() => {});
    const whileImporting = await page.evaluate(
      () => document.querySelector('#il-raised .keep input').disabled,
    );
    await page.waitForFunction(() => /Couldn’t import/.test(document.querySelector('#il-line').textContent));
    await waitForKeptImport(page, `issues:${id}`, { kept: { size: 1 } });
    await page.reload();
    await page.waitForSelector('#f-more');
    await page.click('#f-more');
    await page.click('#f-import');
    await page.waitForSelector('#il-raised');
    const kept = await page.isChecked('#il-raised .keep input');
    say(
      'a failed import keeps its check marks, which cannot change while it runs',
      whileImporting && kept,
      JSON.stringify({ whileImporting, kept }),
    );
    // the Q&A import too: its columns and mode cannot change while it runs, and a failure keeps them as they were
    await page.keyboard.press('Escape');
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.click('#qa-cols');
    await page.click('#qa-import');
    await page.waitForSelector('#im-drop');
    await page.setInputFiles('#im-file', {
      name: 'log.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(
        'Number,Question,Workstream\n1,What is the lock-up test?,Legal\n2,Who signs the waiver?,Legal',
      ),
    });
    await page.waitForSelector('.immap');
    await page.selectOption('[data-immap="workstream"]', '');
    await page.click('[data-immode="append"]');
    await page.evaluate(() => {
      const was = store.dispatch.bind(store);
      store.dispatch = async (c, ...a) => {
        if (c === store.commandNamed('ImportQuestions')) {
          await new Promise((r) => setTimeout(r, 800));
          return { ok: false, error: { kind: 'failed', message: 'the folder could not be written' } };
        }
        return was(c, ...a);
      };
    });
    await page.click('#im-go');
    const locked = await page.evaluate(
      () =>
        document.querySelector('[data-immap="workstream"]').disabled &&
        document.querySelector('[data-immode="merge"]').disabled,
    );
    await page.waitForFunction(() => /Couldn’t import/.test(document.querySelector('#im-line').textContent));
    await waitForKeptImport(page, `qa:${id}`, { choices: { mode: 'append', 'mapping.workstream': null } });
    await page.reload();
    await page.waitForSelector('#qa-add');
    await page.click('#qa-cols');
    await page.click('#qa-import');
    await page.waitForSelector('.immap');
    const qaKept = await page.evaluate(() => ({
      ws: document.querySelector('[data-immap="workstream"]').value,
      mode: document.querySelector('[data-immode].on')?.dataset.immode,
    }));
    say(
      'a failed Q&A import keeps its columns and mode, which cannot change while it runs',
      locked && qaKept.ws === '' && qaKept.mode === 'append',
      JSON.stringify({ locked, qaKept }),
    );
    say('no page errors', !page.errors.length, JSON.stringify(page.errors));
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
