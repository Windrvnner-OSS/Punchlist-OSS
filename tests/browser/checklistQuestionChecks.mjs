import { savedCount, waitForNoSavedChange } from './savedState.mjs';

export async function checkChecklistQuestions({ checklist, SIZES, say }) {
  await checkPhrasingCacheAndReadRetry(checklist, SIZES, say);
  await checkMissingQuestionRetry(checklist, SIZES, say);
  await checkAddDuringRetry(checklist, SIZES, say);
  await checkDraftSurvivesAnotherQuestion(checklist, SIZES, say);
  await checkEscapeKeepsQuestionDraft(checklist, SIZES, say);
  await checkUnreadableFileNameWraps(checklist, SIZES, say);
  await checkAddUnresolvedSlashCommand(checklist, SIZES, say);
}

// a checklist that cannot be read is said so, never taken for an empty one; and one phrasing per deal however
// often the dialog is opened
async function checkPhrasingCacheAndReadRetry(checklist, SIZES, say) {
  const { ctx, page, id } = await checklist('light', SIZES[1]);
  const { phrased, again } = await reopenPhrasingPreview(page, id);
  await checkChecklistReadRetry(page, id, say, phrased, again);
  await ctx.close();
}

async function reopenPhrasingPreview(page, id) {
  await page.evaluate(() => {
    const ai = store.services.ai;
    const phrase = ai.phrase.bind(ai);
    const read = ai.checklist.bind(ai);
    const pending = new Promise((resolve) => {
      window.__finishPhrasing = resolve;
    });
    window.__phrased = 0;
    ai.phrase = (input) => {
      window.__phrased++;
      return pending.then(() => phrase(input));
    };
    ai.checklist = (dealId) =>
      window.__ckFail
        ? Promise.resolve({ ok: false, error: { kind: 'failed', message: 'checklist failed' } })
        : read(dealId);
  });
  for (let i = 0; i < 3; i++) {
    await page.click('#ck-pmore');
    await page.click('#ck-add-unresolved');
    await page.waitForSelector('#au-list .phrow');
    await page
      .locator('#au-count')
      .filter({ hasText: /^Phrasing / })
      .waitFor();
    await page.keyboard.press('Escape');
    await page.waitForSelector('.lnkdlg', { state: 'detached' });
  }
  await page.click('#ck-pmore');
  await page.click('#ck-add-unresolved');
  await page.evaluate(() => window.__finishPhrasing());
  await page.waitForSelector('#au-list .lrow', { timeout: 10000 });
  const phrased = await page.evaluate(() => window.__phrased);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.lnkdlg', { state: 'detached' });
  // a gap asked about elsewhere in between changes the points: the rest were phrased already,
  // so the model is not asked again
  await page.evaluate((d) => {
    const s = store.get();
    const asked = new Set(Object.values(s.questions).map((q) => q.linkedItem?.id));
    const g = s.checklists[d].find((r) => r.result === 'gap' && !asked.has(r.id));
    return store.dispatch(
      store.commandNamed('CreateQuestion'),
      { dealId: d, text: 'Asked elsewhere', linkedItem: g.id },
      { quiet: true }
    );
  }, id);
  await page.click('#ck-pmore');
  await page.click('#ck-add-unresolved');
  await page.waitForSelector('#au-list .lrow', { timeout: 10000 });
  const again = await page.evaluate(() => window.__phrased);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.lnkdlg', { state: 'detached' });
  return { phrased, again };
}

async function checkChecklistReadRetry(page, id, say, phrased, again) {
  await page.evaluate(() => {
    window.__ckFail = true;
  });
  await page.click('#ck-pmore');
  await page.click('#ck-add-unresolved');
  await page.waitForSelector('#au-retry', { timeout: 10000 });
  const add = await page.evaluate(() => ({
    said: document.getElementById('au-failed').textContent,
    foot: !!document.querySelector('.lnkdlg .xfoot'),
    tall: document.querySelector('.lnkdlg').classList.contains('tall'),
    none: !!document.getElementById('au-none'),
    rows: document.querySelectorAll('#au-list .lrow').length,
  }));
  await page.evaluate(() => {
    window.__ckFail = false;
  });
  await page.click('#au-retry');
  const back = await page.waitForSelector('#au-list .lrow', { timeout: 10000 }).then(
    () => true,
    () => false
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('.lnkdlg', { state: 'detached' });
  await page.evaluate(() => {
    window.__ckFail = true;
  });
  await page.evaluate((d) => store.ui({ dialog: { kind: 'closeSettled', dealId: d } }), id);
  await page.waitForSelector('#cs-failed', { timeout: 10000 });
  const cs = await page.evaluate(() => ({
    text: document.getElementById('cs-failed').textContent,
    foot: !!document.querySelector('.lnkdlg .xfoot'),
    tall: document.querySelector('.lnkdlg').classList.contains('tall'),
    empty: !!document.querySelector('#cs-list .emptyline'),
  }));
  await page.evaluate(() => {
    window.__ckFail = false;
  });
  // the failed read's own text, then Retry (#1645)
  const said = 'checklist failed Retry';
  const addOk = add.said === said && !add.foot && !add.tall && !add.none && add.rows === 0 && back;
  const closeOk = cs.text === said && !cs.foot && !cs.tall && !cs.empty;
  say(
    'a checklist that cannot be read says so with Retry, and the dialog asks the model once however often it opens',
    phrased === 1 && again === 1 && addOk && closeOk && !page.errors.length,
    JSON.stringify({ phrased, again, add, back, cs, errors: page.errors })
  );
}

// points the model gives no question are one line with Retry for just those, and the rest can be added; a run
// that failed shows no count above an empty list
async function checkMissingQuestionRetry(checklist, SIZES, say) {
  const { ctx, page } = await checklist('dark', SIZES[0]);
  const { cut, left } = await retryCutOffPhrasing(page);
  await checkRetryForMissingPoint(page, say, cut, left);
  await ctx.close();
}

async function retryCutOffPhrasing(page) {
  await page.evaluate(() => {
    const ai = store.services.ai;
    const was = ai.phrase.bind(ai);
    ai.phrase = async (i) => {
      if (window.__slow) await new Promise((r) => setTimeout(r, 800));
      if (window.__cutAll)
        return {
          ok: false,
          error: { kind: 'failed', message: 'Intelligence’s reply was cut off, so nothing was added' },
        };
      window.__last = i.items.length;
      const r = await was(i);
      return r.ok ? { ok: true, value: r.value.map((t, n) => (n === 1 && !window.__heal ? null : t)) } : r;
    };
    window.__cutAll = true;
  });
  await page.click('#ck-pmore');
  await page.click('#ck-add-unresolved');
  await page.waitForSelector('#au-retry', { timeout: 10000 });
  const cut = await page.evaluate(() => ({
    groups: document.querySelectorAll('#au-list .lgrp').length,
    rows: document.querySelectorAll('#au-list .phrow, #au-list .lrow').length,
    foot: document.getElementById('au-count').textContent,
  }));
  await page.evaluate(() => {
    window.__cutAll = false;
  });
  await page.click('#au-retry');
  await page.waitForSelector('#au-out', { timeout: 10000 });
  const left = await page.evaluate(() => ({
    out: document.getElementById('au-out').textContent,
    inView: !!document.getElementById('au-out').closest('.xfoot'),
    rows: document.querySelectorAll('#au-list .lrow input:checked').length,
    go: document.getElementById('au-go').textContent,
    off: document.getElementById('au-go').disabled,
  }));
  return { cut, left };
}

async function checkRetryForMissingPoint(page, say, cut, left) {
  // a Retry that brings nothing again leaves the count as it was, with no alert beside a working Add
  await page.evaluate(() => {
    window.__cutAll = true;
  });
  await page.click('#au-retry-out');
  await page.waitForSelector('#au-retry-out', { timeout: 10000 });
  const still = await page.evaluate(() => ({
    out: document.getElementById('au-out').textContent,
    alert: !!document.querySelector('#au-count.err, [role=alert]'),
    off: document.getElementById('au-go').disabled,
  }));
  // Retry on that line asks for the one point only, and its question joins the list, checked;
  // Add stays usable meanwhile
  await page.evaluate(() => {
    window.__heal = true;
    window.__cutAll = false;
    window.__slow = true;
  });
  await page.click('#au-retry-out');
  const during = await page.evaluate(() => ({
    out: document.getElementById('au-out').textContent,
    off: document.getElementById('au-go').disabled,
  }));
  await page.waitForSelector('#au-out', { state: 'detached', timeout: 10000 });
  await page.evaluate(() => {
    window.__slow = false;
  });
  const healed = await page.evaluate(() => ({
    last: window.__last,
    rows: document.querySelectorAll('#au-list .lrow input:checked').length,
  }));
  await page.click('#au-go');
  await page.waitForSelector('.lnkdlg', { state: 'detached', timeout: 10000 });
  say(
    'a point with no question is counted beside the count with Retry for just it, ' +
      'a Retry that fails again changes nothing, the rest are added, ' +
      'and a failed run shows no count over an empty list',
    cut.groups === 0 && cut.rows === 0 && /cut off/.test(cut.foot) &&
      left.out === '· 1 point could not be drafted. Retry' && still.out === left.out && !still.alert &&
      !still.off && left.inView && left.rows > 0 &&
      left.go === `Add ${left.rows.toLocaleString('en-US')} question${left.rows === 1 ? '' : 's'}` && !left.off &&
      during.out === '· Drafting 1 more…' && !during.off && healed.last === 1 && healed.rows === left.rows + 1 &&
      !page.errors.length,
    JSON.stringify({ cut, left, still, during, healed, errors: page.errors })
  );
}

// Add pressed while a Retry is drafting adds the questions listed, and the Retry coming back later breaks
// nothing
async function checkAddDuringRetry(checklist, SIZES, say) {
  const { ctx, page } = await checklist('dark', SIZES[0]);
  await page.evaluate(() => {
    const ai = store.services.ai;
    const phrase = ai.phrase.bind(ai);
    ai.phrase = async (input) => {
      const retry = window.__retryGate;
      if (retry) await retry;
      const result = await phrase(input);
      if (!result.ok) return result;
      const value = result.value.map((text, index) => (index === 1 && !retry ? null : text));
      return {
        ok: true,
        get value() {
          if (retry) window.__retryRead = true;
          return value;
        },
      };
    };
  });
  await page.click('#ck-pmore');
  await page.click('#ck-add-unresolved');
  await page.waitForSelector('#au-retry-out', { timeout: 10000 });
  const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
  const questionCount = () =>
    page.evaluate((dealId) => {
      return Object.values(store.get().questions).filter((question) => question.dealId === dealId).length;
    }, id);
  const before = await questionCount();
  const rows = await page.evaluate(() => document.querySelectorAll('#au-list .lrow input:checked').length);
  await page.evaluate(() => {
    window.__retryGate = new Promise((resolve) => {
      window.__releaseRetry = resolve;
    });
  });
  await page.click('#au-retry-out');
  await page.click('#au-go');
  await page.waitForSelector('.lnkdlg', { state: 'detached', timeout: 10000 });
  const added = await questionCount();
  const saved = await savedCount(page, 'question', null);
  await page.evaluate(() => window.__releaseRetry());
  await page.waitForFunction(() => window.__retryRead, null, { timeout: 2000 });
  // The closed preview must neither add questions nor remove any when it consumes the Retry result.
  await waitForNoSavedChange(page, 'question', null, saved, 500);
  const after = await questionCount();
  say(
    'Add pressed while a Retry drafts adds the questions listed, and the Retry coming back later breaks nothing',
    rows > 0 && after === added && after - before === rows && !page.errors.length,
    JSON.stringify({ rows, before, added, after, errors: page.errors })
  );
  await ctx.close();
}

// (lost work): a question being typed on a gap stays when someone else asks about that gap first, and can
// still be logged
async function checkDraftSurvivesAnotherQuestion(checklist, SIZES, say) {
  const { ctx, page, id } = await checklist('light', SIZES[0]);
  const gap = await page.evaluate((d) => {
    const asked = new Set(Object.values(store.get().questions).map((q) => q.linkedItem?.id));
    const g = store.get().checklists[d].find((r) => r.result === 'gap' && r.need && !asked.has(r.id));
    return { id: g.id, text: g.text, need: g.need };
  }, id);
  await page.locator('#ck-rows .ckrow').filter({ hasText: gap.text }).first().click();
  await page.click('#ck-ask');
  const start = await page.inputValue('#ck-ask-text');
  await page.fill('#ck-ask-text', 'Could you send the signed certificate, please?');
  await page.evaluate(
    ([d, g]) =>
      store.dispatch(
        store.commandNamed('CreateQuestion'),
        { dealId: d, text: 'Another PC asked this', linkedItem: g },
        { quiet: true }
      ),
    [id, gap.id]
  );
  await page.waitForSelector('#ck-asked');
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => ({
    box: document.getElementById('ck-ask-text')?.value ?? null,
    ask: !!document.getElementById('ck-ask'),
    log: document.getElementById('ck-ask-log')?.disabled ?? null,
  }));
  await page.click('#ck-ask-log');
  await page
    .waitForFunction(() => !document.getElementById('ck-ask-text'), null, { timeout: 5000 })
    .catch(() => {});
  const logged = await page.evaluate(
    (g) =>
      Object.values(store.get().questions)
        .filter((q) => q.linkedItem?.id === g)
        .map((q) => q.text),
    gap.id
  );
  say(
    'a question typed on a gap stays when another PC asks about the gap first, and can still be logged; ' +
      'the box starts from the need and Ask goes once asked',
    start === gap.need && after.box === 'Could you send the signed certificate, please?' && after.log === false &&
      !after.ask && logged.includes('Could you send the signed certificate, please?') && logged.length === 2 &&
      !(await page.$('#ck-ask')) && !page.errors.length,
    JSON.stringify({ gap, start, after, logged, errors: page.errors })
  );
  await ctx.close();
}

// (lost work): Escape never leaves a kept question with no way back, in either order, and Log question stays
// in sight
async function checkEscapeKeepsQuestionDraft(checklist, SIZES, say) {
  for (const [scheme, size] of [
    ['light', SIZES[0]],
    ['dark', SIZES[1]],
  ]) {
    const { ctx, page, id } = await checklist(scheme, size);
    const gaps = await page.evaluate((d) => {
      const asked = new Set(Object.values(store.get().questions).map((q) => q.linkedItem?.id));
      return store
        .get()
        .checklists[d].filter((r) => r.result === 'gap' && !asked.has(r.id))
        .slice(0, 2)
        .map((g) => ({ id: g.id, text: g.text }));
    }, id);
    await checkQuestionDraftInBothOrders(page, id, gaps, scheme, say);
    await ctx.close();
  }
}

async function checkQuestionDraftInBothOrders(page, id, gaps, scheme, say) {
  const other = (g) =>
    page.evaluate(
      ([d, x]) =>
        store.dispatch(
          store.commandNamed('CreateQuestion'),
          { dealId: d, text: 'Another PC asked this', linkedItem: x },
          { quiet: true }
        ),
      [id, g.id]
    );
  const state = () =>
    page.evaluate(() => {
      const pane = document.getElementById('ck-detail').getBoundingClientRect();
      const log = document.getElementById('ck-ask-log')?.getBoundingClientRect();
      return {
        box: document.getElementById('ck-ask-text')?.value ?? null,
        ask: !!document.getElementById('ck-ask'),
        logIn: log ? log.bottom <= pane.bottom : null,
      };
    });
  // another PC asks while typing, then Escape
  await page.locator('#ck-rows .ckrow').filter({ hasText: gaps[0].text }).first().click();
  await page.click('#ck-ask');
  await page.fill('#ck-ask-text', 'First kept question');
  await other(gaps[0]);
  await page.waitForSelector('#ck-asked');
  await page.waitForTimeout(300);
  const typing = await state();
  await page.press('#ck-ask-text', 'Escape');
  await page.waitForTimeout(200);
  const esc1 = await state();
  await page.click('#ck-ask');
  const back1 = await state();
  // Escape first, then another PC asks
  await page.locator('#ck-rows .ckrow').filter({ hasText: gaps[1].text }).first().click();
  await page.click('#ck-ask');
  await page.fill('#ck-ask-text', 'Second kept question');
  await page.press('#ck-ask-text', 'Escape');
  await other(gaps[1]);
  await page.waitForSelector('#ck-asked');
  await page.waitForTimeout(300);
  const esc2 = await state();
  await page.click('#ck-ask');
  const back2 = await state();
  say(
    `Escape never hides a kept question for good, in either order, and Log question stays in sight (${scheme})`,
    typing.box === 'First kept question' && typing.logIn === true && !typing.ask && esc1.box === null &&
      esc1.ask && back1.box === 'First kept question' && esc2.ask && back2.box === 'Second kept question' &&
      !page.errors.length,
    JSON.stringify({ typing, esc1, back1, esc2, back2, errors: page.errors })
  );
}

// an item held back by documents that cannot be read names them; a long file name wraps in the pane rather
// than widening it
async function checkUnreadableFileNameWraps(checklist, SIZES, say) {
  // no space to break at
  const LONG = 'Proseware_Credit_Agreement_Execution_Version_Clean_incorporating_all_' +
    'lender_comments_received_2026-11-14_FINAL_v12.pdf';
  for (const scheme of ['light', 'dark'])
    for (const size of SIZES) {
      const { ctx, page, id } = await checklist(scheme, size);
      await page.evaluate(
        async ([dealId, long]) => {
          const ai = store.services.ai;
          const c0 = ai.checklist;
          ai.checklist = async (d) => {
            const x = await c0(d);
            x.value = [
              {
                id: 'u1',
                text: 'Credit agreement is executed by all parties',
                result: 'unsettled',
                docs: [],
                why: `The documents chosen for it could not be opened on this PC: ${long}, ` +
                  'Shareholders Agreement.pdf and 3 more.',
              },
              ...x.value,
            ];
            return x;
          };
          await store.refreshChecklist(dealId);
        },
        [id, LONG]
      );
      await page.click('#ck-rows .ckrow:has-text("Credit agreement is executed by all parties")');
      await page.waitForSelector('#ck-why');
      const why = await page.evaluate(() => {
        const p = document.getElementById('ck-why');
        const pane = document.getElementById('ck-detail');
        const box = p.getBoundingClientRect();
        const pb = pane.getBoundingClientRect();
        return {
          text: p.textContent,
          inside: box.right <= pb.right + 0.5 && box.left >= pb.left - 0.5,
          sideways:
            [...pane.querySelectorAll('*')].some(
              (e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== 'visible'
            ) || pane.scrollWidth > pane.clientWidth + 1,
        };
      });
      say(
        `a long file name in why an item could not be checked wraps in the pane (${scheme} ${size.join('x')})`,
        why.text.includes(LONG) && why.inside && !why.sideways && !page.errors.length,
        JSON.stringify(why)
      );
      if (process.env.SHOTS) {
        await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15000 }).catch(() => {});
      }
      if (process.env.SHOTS)
        await page.screenshot({ path: `${process.env.SHOTS}/why-wraps-${scheme}-${size.join('x')}.png` });
      await ctx.close();
    }
}

// #2, #1054: Add All Unresolved is also a slash command in the ask box, and opens the same preview
async function checkAddUnresolvedSlashCommand(checklist, SIZES, say) {
  const { ctx, page } = await checklist('dark', SIZES[0]);
  await page.click('#dask textarea');
  await page.keyboard.type('/unres');
  await page.waitForSelector('.slashmenu [role="option"]');
  await page.press('#dask textarea', 'Enter');
  const opened = await page.waitForSelector('#au-list .lrow', { timeout: 10000 }).then(
    () => true,
    () => false
  );
  const left = await page.evaluate(() => ({
    text: document.querySelector('#dask textarea').value,
    threads: Object.keys(store.get().threads).length,
  }));
  say(
    '#2 the Add All Unresolved slash command opens its preview, and asks nothing',
    opened && left.text === '' && left.threads === 0 && !page.errors.length,
    JSON.stringify({ opened, left, errors: page.errors })
  );
  await ctx.close();
}
