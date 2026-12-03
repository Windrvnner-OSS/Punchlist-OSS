import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { dealOnFindings, open as openPage, URL } from './lostworkSetup.mjs';
import { checkChecklistPasteReload } from './pendingImports.mjs';
import assert from 'node:assert/strict';
import { savedCount, waitForNoSavedChange, waitForSavedRecord } from './savedState.mjs';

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
    // a question closed while its draft is being written, here or by a coworker on another PC, still gets the
    // draft, and Use as response keeps it Closed
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    // a question in a finding's own words, so the stand-in model finds a draft for it
    const title = await page.evaluate(
      (d) => Object.values(store.get().findings).find((f) => f.dealId === d && f.sources.length).title,
      id,
    );
    const mk = (t) =>
      page.evaluate(
        async ([d, t]) => {
          const r = await store.dispatch(store.commandNamed('CreateQuestion'), {
            dealId: d,
            text: t,
            workstream: 'Legal',
          });
          return store.get().ops[r.value.opId].targets.find((x) => x.startsWith('q_'));
        },
        [id, t],
      );
    const here = await mk(`What is the position on ${title}?`);
    const there = await mk(`Please explain: ${title}`);
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    const run = async (q, close) => {
      await page.evaluate((q) => {
        const ai = store.services.ai;
        const draft = ai.draft;
        const held = new Promise((release) => {
          window.__releaseDraft = release;
        });
        ai.draft = async (input) => {
          ai.draft = draft;
          await held;
          return draft.call(ai, input);
        };
        store.ui({ selectedQuestion: q });
      }, q);
      await page.click('.qpanel #q-draft');
      await page.waitForFunction((q) => store.get().questions[q].draft?.status === 'pending', q);
      await close(q);
      await page.waitForFunction((q) => store.get().questions[q].status === 'closed', q);
      await page.evaluate(() => window.__releaseDraft());
      await page.waitForSelector('.qpanel button:has-text("Use as response")');
      const waiting = await page.evaluate(
        (q) => ({
          status: store.get().questions[q].status,
          draft: store.get().questions[q].draft?.status ?? null,
        }),
        q,
      );
      await page.click('.qpanel button:has-text("Use as response")');
      await page.waitForFunction((q) => !!store.get().questions[q].response, q);
      return {
        waiting,
        after: await page.evaluate(
          (q) => ({ status: store.get().questions[q].status, response: store.get().questions[q].response }),
          q,
        ),
      };
    };
    const a = await run(here, async () => {
      await page.click('.qpanel #q-status, .qpanel [aria-haspopup="menu"]');
      await page.click('[role=menuitemradio]:has-text("Closed"), .mi:has-text("Closed")');
    });
    say(
      'closed here mid-draft: the draft arrives and Use as Response keeps it Closed',
      a.waiting.status === 'closed' &&
        a.waiting.draft === 'found' &&
        a.after.status === 'closed' &&
        /^The documents bear on this/.test(a.after.response),
      JSON.stringify(a),
    );
    const b = await run(there, (q) =>
      page.evaluate((q) => __peer.change(q, { status: 'closed' }, { by: 'jdoe', from: 'PC B' }), q),
    );
    say(
      'closed by a coworker on another PC mid-draft: the draft arrives and Use as Response keeps it Closed',
      b.waiting.status === 'closed' &&
        b.waiting.draft === 'found' &&
        b.after.status === 'closed' &&
        /^The documents bear on this/.test(b.after.response),
      JSON.stringify(b),
    );
    say('no page errors', !page.errors.length, JSON.stringify(page.errors));
    await ctx.close();
  }

  {
    // a response being typed when a coworker on another PC closes the question is not thrown away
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
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), q);
    await page.waitForSelector('.qpanel [aria-label="Response"]');
    const typed = 'The sponsor confirms 1.25x, per the signed term sheet';
    await page.focus('.qpanel [aria-label="Response"]');
    await page.keyboard.type(typed.slice(0, 20), { delay: 0 });
    await page.evaluate((q) => __peer.change(q, { status: 'closed' }, { by: 'jdoe', from: 'PC B' }), q);
    await page.keyboard.type(typed.slice(20), { delay: 0 });
    await waitForSavedRecord(page, 'question', q, { response: typed, status: 'closed' });
    await page.waitForFunction(
      ([id, response]) => store.get().questions[id]?.response === response,
      [q, typed],
    );
    // A late conflict must not undo the merged response or reopen the question.
    await page.waitForTimeout(400);
    const where = await page.evaluate(
      (q) => ({
        field: document.querySelector('.qpanel [aria-label="Response"]')?.value ?? null,
        status: store.get().questions[q].status,
        response: store.get().questions[q].response,
        conflict: !!store.get().conflicts[q],
      }),
      q,
    );
    say(
      'typing survives a coworker closing the question',
      where.field === typed &&
        where.response === typed &&
        where.status === 'closed' &&
        !where.conflict &&
        !page.errors.length,
      JSON.stringify({ where, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // a coworker on another PC closes the question before the pending draft has reached their PC: no second
    // version, the draft arrives, and Use as response keeps it Closed
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    const title = await page.evaluate(
      (d) => Object.values(store.get().findings).find((f) => f.dealId === d && f.sources.length).title,
      id,
    );
    const q = await page.evaluate(
      async ([d, t]) => {
        const r = await store.dispatch(store.commandNamed('CreateQuestion'), {
          dealId: d,
          text: t,
          workstream: 'Legal',
        });
        return store.get().ops[r.value.opId].targets.find((x) => x.startsWith('q_'));
      },
      [id, `What is the position on ${title}?`],
    );
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), q);
    await page.waitForSelector('.qpanel #q-draft');
    await page.click('.qpanel #q-draft');
    await page.waitForFunction((q) => store.get().questions[q].draft?.status === 'pending', q);
    // made without knowledge of this PC's version: the question as it was before the draft was asked for, closed
    await page.evaluate(
      (q) => __peer.edit(q, { status: 'closed', draft: undefined }, { by: 'jdoe', from: 'PC B' }),
      q,
    );
    await page
      .waitForSelector('.qpanel button:has-text("Use as response")', { timeout: 8000 })
      .catch(() => {});
    const waiting = await page.evaluate(
      (q) => ({
        status: store.get().questions[q].status,
        draft: store.get().questions[q].draft?.status ?? null,
        conflict: !!store.get().conflicts[q],
      }),
      q,
    );
    const draftText = await page.evaluate((id) => store.get().questions[id]?.draft?.text, q);
    assert.ok(draftText, 'The pending draft must arrive after the coworker closes the question');
    await page.click('.qpanel button:has-text("Use as response")');
    await waitForSavedRecord(page, 'question', q, { response: draftText, status: 'closed' });
    await page.waitForFunction(([id, response]) => store.get().questions[id]?.response === response, [q, draftText]);
    const usedCount = await savedCount(page, 'question', q);
    await waitForNoSavedChange(page, 'question', q, usedCount, 400);
    const after = await page.evaluate(
      (q) => ({
        status: store.get().questions[q].status,
        response: store.get().questions[q].response,
        conflict: !!store.get().conflicts[q],
      }),
      q,
    );
    say(
      "a coworker's close crossing the pending draft: one version, the draft arrives, and Use "
        + "as response keeps it Closed",
      !waiting.conflict &&
        waiting.status === 'closed' &&
        waiting.draft === 'found' &&
        !after.conflict &&
        after.status === 'closed' &&
        /^The documents bear on this/.test(after.response) &&
        !page.errors.length,
      JSON.stringify({ waiting, after, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // a date typed in part is never dropped when its field is left, nor drawn over by another PC's date; at deal
    // scale (2,000 questions)
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    // every other question answered with a date, the others answered without one
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      n: null,
      text: `Item ${String(i + 1).padStart(4, '0')}: provide the executed agreement and all amendments.`,
      askedBy: 'Lamna Capital',
      received: '2026-10-28',
      workstream: 'Legal',
      priority: '',
      response: 'Uploaded to the data room, folder 2.1.',
      respondedBy: 'Northwind Sponsor LP',
      responded: i % 2 ? '' : '2026-11-02',
      status: 'answered',
    }));
    const r = await page.evaluate(
      ([d, rows]) =>
        store.dispatch(
          store.commandNamed('ImportQuestions'),
          { dealId: d, mode: 'append', rows },
          { quiet: true },
        ),
      [id, rows],
    );
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('.md .list');
    const qOf = (n) => page.evaluate((n) => Object.values(store.get().questions).find((q) => q.n === n), n);
    const D = '.qpanel .qlbl [aria-label="Date"]';
    const at = (sel = D) =>
      page.evaluate((sel) => {
        const i = document.querySelector(sel);
        return {
          v: i.value,
          type: i.type,
          inPart: i.validity.badInput,
          notes: [...i.closest('.efwrap').querySelectorAll('.efstate')].map((e) => e.textContent),
        };
      }, sel);
    const open1 = async (n) => {
      await page.evaluate(
        (n) => store.ui({ selectedQuestion: Object.values(store.get().questions).find((q) => q.n === n).id }),
        n,
      );
      await page.waitForFunction(
        (n) => document.querySelector('.qpanel .qph .n')?.textContent === 'Q' + n,
        n,
      );
      await page.waitForTimeout(200);
    };
    const into = async () => {
      await page.focus('.qpanel .qlbl [aria-label="Responded by"]');
      await page.keyboard.press('Tab');
    };
    const leave = async () => {
      await page.click('.qpanel .qleft .qlbl');
      await page.waitForTimeout(700);
    };
    const NOTE = 'Not saved: Enter a real date';
    // an empty date: month and day typed, then the field left
    await open1(2);
    await into();
    await page.keyboard.type('11');
    await page.keyboard.type('02');
    await leave();
    const a = await at();
    const a2 = (await qOf(2)).responded;
    // a saved date with its month taken out, then left: the parts stay, the saved date is untouched
    await open1(1);
    await into();
    await page.keyboard.press('Backspace');
    await leave();
    const b = await at();
    const b2 = (await qOf(1)).responded;
    // ... and finishing it later saves it
    await page.focus(D);
    const q1 = (await qOf(1)).id;
    await page.keyboard.type('12');
    await page.click('.qpanel .qleft .qlbl');
    await waitForSavedRecord(page, 'question', q1, { responded: '2026-12-02' });
    await page.waitForFunction((id) => store.get().questions[id]?.responded === '2026-12-02', q1);
    const b3 = (await qOf(1)).responded;
    say(
      'a date typed in part stays in its field with "Not saved: Enter a real date"; the saved date is untouched',
      r.ok &&
        a.inPart &&
        a.type === 'date' &&
        a.notes.join() === NOTE &&
        a2 === '' &&
        b.inPart &&
        b.notes.join() === NOTE &&
        b2 === '2026-11-02' &&
        b3 === '2026-12-02',
      JSON.stringify({ a, a2, b, b2, b3 }),
    );
    // another PC changes some other part of the question: the parts stay
    await open1(4);
    const q4 = (await qOf(4)).id;
    await into();
    await page.keyboard.type('11');
    await page.keyboard.type('02');
    await leave();
    await page.evaluate((q) => __peer.change(q, { priority: 'Low' }, { by: 'jdoe', from: 'PC B' }), q4);
    await page.waitForFunction((q) => store.get().questions[q].priority === 'Low', q4);
    await page.waitForTimeout(300);
    const c = await at();
    // another PC dates the question while it is typed in part: asked about, not drawn over
    await open1(6);
    const q6 = (await qOf(6)).id;
    await into();
    await page.keyboard.type('11');
    await page.keyboard.type('02');
    await page.evaluate(
      (q) => __peer.change(q, { responded: '2026-12-01' }, { by: 'jdoe', from: 'PC B' }),
      q6,
    );
    await page.waitForFunction((q) => store.get().questions[q].responded === '2026-12-01', q6);
    await page.waitForTimeout(300);
    const d = await at();
    await leave();
    const d2 = await at();
    await page.click('.qpanel .qlbl .efstate.ext button:has-text("Keep mine")');
    await page.waitForTimeout(200);
    const d3 = await at();
    await page.focus(D);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.type('2026');
    await page.click('.qpanel .qleft .qlbl');
    await waitForSavedRecord(page, 'question', q6, { responded: '2026-11-02' });
    await page.waitForFunction((id) => store.get().questions[id]?.responded === '2026-11-02', q6);
    const d4 = (await qOf(6)).responded;
    say(
      'another PC never draws over a date typed in part: a change elsewhere is asked about, '
        + 'and Keep mine keeps the parts',
      c.inPart &&
        c.notes.join() === NOTE &&
        d.inPart &&
        /^Changed elsewhere/.test(d.notes.join()) &&
        d2.inPart &&
        d2.notes.length === 1 &&
        d3.inPart &&
        d3.notes.join() === NOTE &&
        d4 === '2026-11-02',
      JSON.stringify({ c, d, d2, d3, d4 }),
    );
    // Take theirs puts the other PC's date over the parts; Escape takes the parts back to what the field held
    await open1(8);
    const q8 = (await qOf(8)).id;
    await into();
    await page.keyboard.type('11');
    await page.keyboard.type('02');
    await leave();
    await page.evaluate(
      (q) => __peer.change(q, { responded: '2026-12-01' }, { by: 'jdoe', from: 'PC B' }),
      q8,
    );
    await page.waitForFunction((q) => store.get().questions[q].responded === '2026-12-01', q8);
    await page.waitForTimeout(300);
    await page.click('.qpanel .qlbl .efstate.ext button:has-text("Take theirs")');
    await page.waitForTimeout(300);
    const e = await at();
    await open1(10);
    await into();
    await page.keyboard.type('11');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const f = await at();
    await open1(11);
    await into();
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    const g = await at();
    const g2 = (await qOf(11)).responded;
    say(
      'Take Theirs and Escape put a whole date back over the parts',
      e.v === '2026-12-01' &&
        !e.inPart &&
        !e.notes.length &&
        !f.inPart &&
        f.v === '' &&
        !g.inPart &&
        g.v === '2026-11-02' &&
        g2 === '2026-11-02',
      JSON.stringify({ e, f, g, g2 }),
    );
    // the Received date beside the question's details does the same
    await open1(13);
    await page.focus('.qpanel .qph [aria-label="Received"]');
    await page.keyboard.press('Backspace');
    await leave();
    const h = await at('.qpanel .qph [aria-label="Received"]');
    const h2 = (await qOf(13)).received;
    say(
      'the Received date typed in part stays too',
      h.inPart && h.notes.join() === NOTE && h2 === '2026-10-28',
      JSON.stringify({ h, h2 }),
    );
    say('no page errors', !page.errors.length, JSON.stringify(page.errors));
    await ctx.close();
  }

  {
    // #931: a reload while the master checklist is written keeps the paste and its review
    const { ctx, page } = await open();
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Proseware');
    await page.click('#nd-create');
    await page.waitForSelector('#u-menu');
    await checkChecklistPasteReload(page, say);
    say('#931 no page errors', !page.errors.length, JSON.stringify(page.errors));
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
