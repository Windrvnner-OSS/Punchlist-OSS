import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { dealOnFindings, open as openPage, URL } from './lostworkSetup.mjs';
import { waitForKeptDraft, waitForSavedRecord } from './savedState.mjs';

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
    // a half-written new finding survives changing tab and coming back; Cancel clears it
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    await page.click('#f-new');
    await page.fill('#af-title', 'Step-in rights are thin');
    await page.fill('#af-body', 'Only 30 days to step in.');
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.goBack();
    await page.waitForSelector('.flagrow');
    const back = await page.evaluate(() => ({
      title: document.querySelector('#af-title')?.value ?? null,
      body: document.querySelector('#af-body')?.value ?? null,
    }));
    await page.click('#af-cancel');
    await page.click('#f-new');
    const fresh = await page.evaluate(() => document.querySelector('#af-title')?.value ?? null);
    say(
      'a half-written new finding is kept across tabs until created or canceled',
      back.title === 'Step-in rights are thin' &&
        back.body === 'Only 30 days to step in.' &&
        fresh === '' &&
        !page.errors.length,
      JSON.stringify({ back, fresh, errors: page.errors }),
    );
    await ctx.close();
  }
  {
    // a delete that is slow to save does not move the person off the question they opened meanwhile, nor drop
    // their typing
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    const qs = [];
    for (const t of ['One?', 'Two?', 'Three?', 'Four?', 'Five?'])
      qs.push(
        await page.evaluate(
          async ([d, t]) => {
            const r = await store.dispatch(store.commandNamed('CreateQuestion'), {
              dealId: d,
              text: t,
              workstream: 'Legal',
            });
            return store.get().ops[r.value.opId].targets.find((x) => x.startsWith('q_'));
          },
          [id, t],
        ),
      );
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), qs[1]);
    await page.waitForSelector('.qpanel [aria-label="Delete question"]');
    await page.evaluate(() => {
      const repo = store.services.repo;
      const t = repo.transaction.bind(repo);
      repo.transaction = async (x) => {
        if (window.__slow) await new Promise((r) => setTimeout(r, 1500));
        return t(x);
      };
      window.__slow = true;
    });
    await page.click('.qpanel [aria-label="Delete question"]');
    await page.click('#ask-go');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), qs[4]);
    await page.waitForSelector('.qpanel [aria-label="Response"]');
    await page.evaluate(() => {
      window.__slow = false;
    });
    await page.focus('.qpanel [aria-label="Response"]');
    await page.keyboard.type('Typed while the delete was saving', { delay: 60 });
    await waitForSavedRecord(page, 'question', qs[1], null);
    await page.waitForFunction((id) => !store.get().questions[id], qs[1]);
    // The delayed delete must not move selection or clear the other question's response.
    await page.waitForTimeout(800);
    const after = await page.evaluate(() => ({
      on: store.get().ui.selectedQuestion,
      field: document.querySelector('.qpanel [aria-label="Response"]')?.value ?? null,
    }));
    say(
      'a slow delete leaves the newly opened question and its typing alone',
      after.on === qs[4] && after.field === 'Typed while the delete was saving' && !page.errors.length,
      JSON.stringify({ after, want: qs[4], errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // the response box fills its column in the question panel (it shrank to one line when the field was wrapped
    // for Draft all)
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    const q = await page.evaluate(async (d) => {
      const r = await store.dispatch(store.commandNamed('CreateQuestion'), {
        dealId: d,
        text: 'Please confirm the lock-up ratio.',
        workstream: 'Legal',
      });
      return store.get().ops[r.value.opId].targets.find((x) => x.startsWith('q_'));
    }, id);
    await page.evaluate(
      ([d, q]) =>
        store.dispatch(store.commandNamed('SetResponse'), {
          dealId: d,
          questionId: q,
          response: Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long response.`).join('\n'),
        }),
      [id, q],
    );
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), q);
    await page.waitForSelector('.qpanel [aria-label="Response"]');
    await page.waitForTimeout(300);
    const h = await page.evaluate(() =>
      Math.round(document.querySelector('.qpanel [aria-label="Response"]').getBoundingClientRect().height),
    );
    say(
      'the response box in the question panel is not squeezed to one line',
      h > 150 && !page.errors.length,
      JSON.stringify({ height: h, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // what was typed in a form that is not a record yet comes back after the app is closed and opened again (a
    // reload here)
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    const restart = async (sel) => {
      await page.reload();
      await page.waitForSelector(sel);
      await page.waitForTimeout(300);
    };
    // a new finding
    await page.click('#f-new');
    await page.fill('#af-title', 'Step-in period is short');
    await page.fill('#af-body', 'Only 30 days to step in.');
    await restart('.flagrow');
    const made = await page.evaluate(() => [
      document.querySelector('#af-title')?.value,
      document.querySelector('#af-body')?.value,
    ]);
    say(
      'a half-written new finding comes back after a restart',
      made[0] === 'Step-in period is short' && made[1] === 'Only 30 days to step in.',
      JSON.stringify(made),
    );
    await page.click('#af-cancel');
    // a finding's edit, and its closing note
    await page.click('.flagrow >> nth=0');
    await page.waitForSelector('#f-edit');
    await page.click('#f-edit');
    await page.fill('#fe-title', 'A title I am still writing');
    await restart('#f-edit');
    const edit = await page.evaluate(() => document.querySelector('#fe-title')?.value);
    await page.click('#fe-cancel');
    await page.click('#f-status');
    await page.click('.stmenu .mi:has-text("Closed")');
    await page.fill('#fnote-text', 'Confirmed with counsel');
    await restart('#f-edit');
    const note = await page.evaluate(() => document.querySelector('#fnote-text')?.value);
    say(
      'a finding edit and a closing note come back after a restart',
      edit === 'A title I am still writing' && note === 'Confirmed with counsel',
      JSON.stringify({ edit, note }),
    );
    // a question asked from the Checklist
    await page.goto(URL + '#checklist-' + id);
    await page.waitForSelector('#ck-rows .ckrow');
    await page.click('#ck-rows .ckrow >> nth=0');
    await page.click('#ck-ask');
    await page.fill('#ck-ask-text', 'Which lock-up ratio was agreed?');
    await restart('#ck-rows .ckrow');
    // Open the item again if the page did not keep it open.
    if (!(await page.$('#ck-ask-text'))) await page.click('#ck-rows .ckrow >> nth=0');
    await page.waitForSelector('#ck-ask-text', { timeout: 3000 }).catch(() => {});
    const asked = await page.evaluate(() => document.querySelector('#ck-ask-text')?.value);
    say(
      'a half-typed Checklist question comes back after a restart',
      asked === 'Which lock-up ratio was agreed?',
      JSON.stringify(asked),
    );
    // the ask box on a deal's page, and the composer under a conversation
    await page.goto(URL + '#overview-' + id);
    await page.waitForSelector('#ov-checklist');
    await page.fill('.askbox textarea', 'What does the lock-up test?');
    await restart('#ov-checklist');
    const ask = await page.inputValue('.askbox textarea');
    say(
      'the ask box keeps its text after a restart',
      ask === 'What does the lock-up test?',
      JSON.stringify(ask),
    );
    say('no page errors', !page.errors.length, JSON.stringify(page.errors));
    // a crash gives no page-hide: what was typed a moment before is kept all the same
    await page.fill('.askbox textarea', 'Typed just before a crash');
    await waitForKeptDraft(page, 'composer', [{ need: 'Typed just before a crash' }]);
    const cdp = await ctx.newCDPSession(page);
    void cdp.send('Page.crash').catch(() => {});
    // The crash call itself never answers because the page is gone.
    await page.waitForEvent('crash', { timeout: 5000 }).catch(() => {});
    const again = await ctx.newPage();
    await again.goto(URL + '#overview-' + id);
    await again.waitForSelector('#ov-checklist');
    await again.waitForTimeout(300);
    const crashed = await again.inputValue('.askbox textarea');
    say('a crash keeps what was typed', crashed === 'Typed just before a crash', JSON.stringify(crashed));
    await ctx.close();
  }

  {
    // #60: files attached on Home and on a deal and not yet sent come back after a restart, and go with the message
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    const pdf = (name) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF stand-in') });
    await page.goto(URL + '#deals');
    await page.waitForSelector('#homeask #p-attach');
    await page.fill('#homeask textarea', 'What do the board minutes approve?');
    await page.setInputFiles('#homeask input[type=file]', pdf('Board minutes.pdf'));
    await page.waitForSelector('#homeask .chip.att:not(.pending)');
    await page.goto(URL + '#overview-' + id);
    await page.waitForSelector('#ov-checklist');
    await page.fill(
      '.askbox textarea',
      'Please review the attached renewal schedule for its outstanding covenants.',
    );
    await page.setInputFiles('.askbox input[type=file]', pdf('Renewal schedule.pdf'));
    await page.waitForSelector('.askbox .chip.att:not(.pending)');
    await waitForKeptDraft(page, 'composer-files', [
      { need: { name: 'Board minutes.pdf' } },
      { need: { name: 'Renewal schedule.pdf', dealId: id } },
    ]);
    const cdp = await ctx.newCDPSession(page);
    void cdp.send('Page.crash').catch(() => {}); // the call itself never answers: the page is gone
    await page.waitForEvent('crash', { timeout: 5000 }).catch(() => {});
    const again = await ctx.newPage();
    again.errors = [];
    again.on('pageerror', (e) => again.errors.push(e.message));
    const chips = async (box) => {
      await again.waitForSelector(box + ' .chip.att', { timeout: 5000 }).catch(() => {});
      return again.evaluate(
        (sel) => [...document.querySelectorAll(sel)].map((c) => c.textContent),
        box + ' .chip.att',
      );
    };
    await again.goto(URL + '#overview-' + id);
    await again.waitForSelector('#ov-checklist');
    const onDeal = await chips('.askbox');
    await again.goto(URL + '#deals');
    await again.waitForSelector('#homeask');
    const onHome = await chips('#homeask');
    await again.press('#homeask textarea', 'Enter');
    const sentWith = await chips('.msgs .matt');
    const back = onDeal.join() === 'Renewal schedule.pdf' && onHome.join() === 'Board minutes.pdf';
    say(
      '#60 unsent attachments come back after a restart, on a deal and on Home',
      back,
      JSON.stringify({ onDeal, onHome }),
    );
    const sent = sentWith.join() === 'Board minutes.pdf' && !again.errors.length;
    say(
      '#60 a restored attachment goes with its message',
      sent,
      JSON.stringify({ sentWith, errors: again.errors }),
    );
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
