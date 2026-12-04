// Work a person typed must never be thrown away. One check per reported lost-work item,
// each named by its issue number.
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { captureResponseAtExit, dealOnFindings, open as openPage, URL } from './lostworkSetup.mjs';
import { openRename } from './dealMenu.mjs';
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
    // Escape or the × on the New deal dialog keeps what was typed for the next time it opens; Cancel discards it
    const { ctx, page } = await open();
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Proseware');
    await page.click('#nd-paste');
    await page.fill('#nd-path', 'C:\\Deals\\Proseware');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#nd-name', { state: 'detached' });
    await page.click('#fr-new');
    await page.waitForSelector('#nd-name');
    const back = await page.evaluate(() => ({
      name: document.querySelector('#nd-name').value,
      path: document.querySelector('#nd-path')?.value,
    }));
    // the × dismisses as Escape does (no Cancel button), so it keeps what was typed too
    await page.click('#nd-x');
    await page.waitForSelector('#nd-name', { state: 'detached' });
    await page.click('#fr-new');
    await page.waitForSelector('#nd-name');
    const again = await page.evaluate(() => document.querySelector('#nd-name').value);
    say(
      'a dismissed New Deal comes back as it was left, by Escape or the ×',
      back.name === 'Proseware' &&
        back.path === 'C:\\Deals\\Proseware' &&
        again === 'Proseware' &&
        !page.errors.length,
      JSON.stringify({ back, again, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // a path typed but not yet added is part of the deal on Create, not silently dropped
    const { ctx, page } = await open();
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Coho');
    await page.click('#nd-paste');
    await page.fill('#nd-path', 'reports');
    await page.click('#nd-create');
    await page
      .waitForFunction(() => /^#(overview|deal)-d_/.test(location.hash), null, { timeout: 15000 })
      .catch(() => {});
    const folders = await page.evaluate(
      () =>
        Object.values(store.get().deals)
          .find((d) => d.name.endsWith('Coho'))
          ?.folders.map((f) => f.path) ?? null,
    );
    say(
      'a typed but un-added folder path goes into the deal on Create',
      JSON.stringify(folders) === '["reports"]' && !page.errors.length,
      JSON.stringify({ folders, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // #35: a path typed while the first one is still being read stays in the field when the first scan finishes
    const { ctx, page } = await open();
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Coho');
    await page.click('#nd-paste');
    await page.evaluate(() => {
      const scan = store.services.docs.scanFolder.bind(store.services.docs);
      store.services.docs.scanFolder = async (...args) => {
        await new Promise((resume) => {
          window.resumeScan = resume;
        });
        return scan(...args);
      };
    });
    await page.fill('#nd-path', 'reports');
    await page.click('#nd-addpath');
    await page.waitForFunction(() => typeof window.resumeScan === 'function');
    await page.fill('#nd-path', 'C:\\Deals\\Coho\\Second folder');
    await page.evaluate(() => window.resumeScan());
    await page.waitForSelector('.ndrow');
    const typed = await page.inputValue('#nd-path');
    const rows = await page.locator('.ndrow').count();
    say(
      '#35 a path typed during a scan is kept',
      typed === 'C:\\Deals\\Coho\\Second folder' && rows === 1 && !page.errors.length,
      JSON.stringify({ typed, rows, errors: page.errors }),
    );
    // the path that was added, left unchanged, is still cleared once it is on the list
    await page.evaluate(() => {
      window.resumeScan = null;
    });
    await page.fill('#nd-path', 'models');
    await page.click('#nd-addpath');
    await page.waitForFunction(() => typeof window.resumeScan === 'function');
    await page.evaluate(() => window.resumeScan());
    await page.waitForFunction(() => document.querySelectorAll('.ndrow').length === 2);
    const cleared = await page.inputValue('#nd-path');
    say(
      '#35 an added path is still cleared',
      cleared === '' && !page.errors.length,
      JSON.stringify({ cleared }),
    );
    await ctx.close();
  }

  {
    // a half-typed question in the Checklist pane survives moving to another item, closing the pane and Escape;
    // Cancel clears it
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    await page.goto(URL + '#checklist-' + id);
    await page.waitForSelector('#ck-rows .ckrow');
    await page.click('#ck-rows .ckrow >> nth=0');
    await page.click('#ck-ask');
    await page.fill('#ck-ask-text', 'Please send the signed lock-up waiver');
    await page.click('#ck-rows .ckrow >> nth=1');
    await page.waitForTimeout(150);
    await page.click('#ck-rows .ckrow >> nth=0');
    await page.waitForTimeout(150);
    const afterMove = await page.evaluate(() => document.querySelector('#ck-ask-text')?.value ?? null);
    await page.focus('#ck-ask-text');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    await page.click('#ck-ask');
    await page.waitForTimeout(100);
    const afterEscape = await page.evaluate(() => document.querySelector('#ck-ask-text')?.value ?? null);
    await page.click('#ck-ask-cancel');
    await page.click('#ck-ask');
    const afterCancel = await page.evaluate(() => document.querySelector('#ck-ask-text')?.value ?? null);
    say(
      'a half-typed Checklist question is kept until it is logged or canceled',
      afterMove === 'Please send the signed lock-up waiver' &&
        afterEscape === afterMove &&
        afterCancel === '' &&
        !page.errors.length,
      JSON.stringify({ afterMove, afterEscape, afterCancel, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // a start-up that fails for a reason other than the network says so and offers Retry, instead of loading for ever
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 736 } });
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    await ctx.addInitScript(() => {
      window.__fail = { startFails: true };
    });
    await page.goto(URL);
    await page.waitForSelector('#boot-retry', { timeout: 8000 }).catch(() => {});
    const shown = await page.evaluate(() => ({
      text: document.querySelector('#boot-error')?.textContent ?? null,
      booting: document.body.classList.contains('booting'),
    }));
    await page.evaluate(() => {
      window.__fail = {};
    });
    await page.click('#boot-retry').catch(() => {});
    await page.waitForSelector('#fr-new', { timeout: 8000 }).catch(() => {});
    const started = await page.evaluate(() => !!document.querySelector('#fr-new'));
    say(
      'a failed start says why and Retry starts the app',
      /could not be read/.test(shown.text ?? '') && started && !page.errors.length,
      JSON.stringify({ shown, started, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // nobody signed in at start-up shows on the start screen with Retry, not the offline bar
    const { ctx, page } = await open();
    await ctx.addInitScript(() => {
      window.__fail = { signedOut: true };
    });
    await page.goto(URL);
    await page.waitForSelector('#boot-retry', { timeout: 8000 }).catch(() => {});
    const shown = await page.evaluate(() => ({
      text: document.querySelector('#boot-error')?.textContent ?? null,
      offline: !!document.querySelector('.netbar'),
    }));
    await page.evaluate(() => {
      window.__fail = {};
    });
    await page.click('#boot-retry').catch(() => {});
    await page.waitForSelector('#fr-new', { timeout: 8000 }).catch(() => {});
    const started = await page.evaluate(() => !!document.querySelector('#fr-new'));
    say(
      'nobody signed in says so on the start screen, and Retry starts the app',
      /^Nobody is signed in\. Retry$/.test(shown.text ?? '') &&
        !shown.offline &&
        started &&
        !page.errors.length,
      JSON.stringify({ shown, started, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // text typed in a response just before another PC's change to the same question arrives is not wiped
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    await page.evaluate(() =>
      __peer.sync({
        self: { id: 'pc1', label: 'PC A' },
        peers: [{ id: 'pc2', label: 'PC B', by: 'jdoe', lastChangeAt: '2026-11-09T23:14:00.000Z' }],
      }),
    );
    const q = await page.evaluate(async (d) => {
      const r = await store.dispatch(store.commandNamed('CreateQuestion'), {
        dealId: d,
        text: 'Please confirm the lock-up ratio.',
        workstream: 'Legal',
      });
      return store.get().ops[r.value.opId].targets.find((x) => x.startsWith('q_'));
    }, id);
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('.md .li, .qt tr, #qa-add');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), q);
    await page.waitForSelector('.qpanel textarea.rtext, .qpanel [aria-label="Response"]');
    const typed = 'The sponsor confirms 1.25x, per the signed term sheet';
    await page.focus('.qpanel [aria-label="Response"]');
    await page.keyboard.type(typed, { delay: 0 });
    await page.evaluate(
      (q) =>
        __peer.edit(q, { priority: 'Low' }, { by: 'jdoe', from: 'PC B', at: '2026-11-09T23:14:00.000Z' }),
      q,
    ); // before the half-second save
    await page.waitForSelector('#conflict', { timeout: 1500 });
    const clash = await page.evaluate(() => !!document.querySelector('#conflict'));
    if (clash) {
      await page.click('#conflict .cfl-v >> nth=0');
      await page.click('#conflict .cfl-keep').catch(() => {});
      await page.waitForSelector('#conflict', { state: 'detached', timeout: 5000 }).catch(() => {});
      await page.waitForFunction(({ id, text }) => {
        const panel = document.querySelector('.qpanel');
        const marked = /Not saved|Changed elsewhere/.test(panel?.textContent ?? '');
        const present = [...(panel?.querySelectorAll('textarea') ?? [])].some((field) => field.value === text);
        return (marked && present) || store.get().questions[id]?.response === text;
      }, { id: q, text: typed }, { timeout: 400 });
      // A late update after resolving the conflict must not wipe the typed response.
      await page.waitForTimeout(400);
    }
    const where = await page.evaluate(
      (t) => ({
        field:
          [...document.querySelectorAll('.qpanel textarea')].find((e) => e.value.includes(t))?.value ?? null,
        notSaved: /Not saved|Changed elsewhere/.test(document.querySelector('.qpanel')?.textContent ?? ''),
        saved: Object.values(store.get().questions).some((x) => x.response.includes(t)),
      }),
      typed,
    );
    say(
      "typing is never wiped by another PC's change to the same record",
      clash && ((where.field === typed && where.notSaved) || where.saved) && !page.errors.length,
      JSON.stringify({ clash, where, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // a response that could not be saved stays, marked, when another question is opened and when another PC changes it
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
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
    const q1 = await mk('Please confirm the lock-up ratio.');
    const q2 = await mk('Provide the budget.');
    await page.goto(URL + '#qa-' + id);
    await page.waitForSelector('#qa-add');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), q1);
    await page.waitForSelector('.qpanel [aria-label="Response"]');
    // the browser's storage refuses every write of a change to a question while the person types
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      window.__realSet = set;
      Storage.prototype.setItem = function (k, v) {
        if (String(v).includes('"kind":"question"')) {
          const e = new Error('quota');
          e.name = 'QuotaExceededError';
          throw e;
        }
        return set.call(this, k, v);
      };
    });
    const typed = 'Confirmed at 1.25x by the sponsor';
    await page.focus('.qpanel [aria-label="Response"]');
    await page.keyboard.type(typed);
    await page.click('.qpanel .qlbl, .qpanel h3, body', { position: { x: 5, y: 5 } }).catch(() => {});
    await waitForKeptDraft(page, 'edit-field', [{ key: `${q1}:response`, need: { text: typed } }]);
    await page.waitForSelector('.qpanel .efstate.fail');
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), q2);
    await page.waitForTimeout(300);
    await page.evaluate((q) => store.ui({ selectedQuestion: q }), q1);
    await page.waitForTimeout(300);
    const back = await page.evaluate(() => ({
      text: document.querySelector('.qpanel [aria-label="Response"]')?.value ?? null,
      mark: /Not saved/.test(document.querySelector('.qpanel')?.textContent ?? ''),
    }));
    await page.evaluate(() => {
      Storage.prototype.setItem = window.__realSet;
    });
    say(
      'unsaved response text survives opening another question',
      back.text === typed && back.mark && !page.errors.length,
      JSON.stringify({ back, errors: page.errors }),
    );
    const checkpoints = await captureResponseAtExit(page, q1);
    say('hidden preserves the session and pagehide captures mounted text before closing',
      checkpoints.length === 1 && checkpoints[0] === '  Latest response before exit.\nKeep the exact spacing.  ',
      JSON.stringify(checkpoints));
    await ctx.close();
  }

  {
    // a rename box or a half-typed counterparty never carries over to the deal Back goes to
    const { ctx, page } = await open();
    const a = await dealOnFindings(page, 'Trey');
    await page.click('#fr-new, #new-deal');
    await page.waitForSelector('#nd-name, #add-new');
    if (await page.$('#add-new')) await page.click('#add-new');
    await page.fill('#nd-name', 'Datum');
    await page.click('#nd-create');
    await page.waitForFunction(() => Object.values(store.get().deals).length === 2);
    const b = await page.evaluate(
      () => Object.values(store.get().deals).find((d) => d.name.endsWith('Datum')).id,
    );
    await page.goto(URL + '#overview-' + a);
    await page.waitForSelector('#deal-more');
    await page.goto(URL + '#overview-' + b);
    await page.waitForSelector('#deal-more');
    await openRename(page);
    await page.fill('#deal-name', 'Renamed by mistake');
    await page.goBack();
    await page.waitForFunction((a) => location.hash.endsWith(a), a);
    await page.waitForTimeout(300);
    const boxOnA = await page.evaluate(() => !!document.querySelector('#deal-name'));
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    const names = await page.evaluate(() =>
      Object.values(store.get().deals)
        .map((d) => d.name)
        .sort(),
    );
    say(
      'a rename box does not survive Back and rename the other deal',
      !boxOnA && !names.some((n) => n.includes('Renamed by mistake')) && names.includes('Project Trey'),
      JSON.stringify({ boxOnA, names }),
    );
    await page.goto(URL + '#overview-' + b);
    await page.waitForSelector('[aria-label="Counterparty"]');
    await page.focus('[aria-label="Counterparty"]');
    await page.keyboard.type('Datum Sponsor LLC');
    await page.goBack();
    await page.waitForFunction((a) => location.hash.endsWith(a), a);
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    await waitForSavedRecord(page, 'deal', b, { counterparty: 'Datum Sponsor LLC' });
    await page.waitForFunction((id) => store.get().deals[id].counterparty === 'Datum Sponsor LLC', b);
    // A late save must not put the counterparty on the deal reached by Back.
    await page.waitForTimeout(900);
    const cp = await page.evaluate(
      ([a, b]) => ({
        a: store.get().deals[a].counterparty,
        b: store.get().deals[b].counterparty,
        fieldOnA: document.querySelector('[aria-label="Counterparty"]')?.value,
      }),
      [a, b],
    );
    say(
      'a counterparty typed on one deal is saved there and never lands on the deal Back goes to',
      cp.a === '' && cp.b === 'Datum Sponsor LLC' && cp.fieldOnA === '' && !page.errors.length,
      JSON.stringify({ cp, errors: page.errors }),
    );
    await ctx.close();
  }

  {
    // Down on a finding page never moves away from an open edit, so the edit is not thrown away
    const { ctx, page } = await open();
    const id = await dealOnFindings(page);
    await page.click('.flagrow >> nth=0');
    await page.waitForSelector('#f-edit');
    const first = await page.evaluate(() => location.hash);
    await page.click('#f-edit');
    await page.fill('#fe-title', 'A title I am still writing');
    await page.focus('#fe-save');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => ({
      hash: location.hash,
      title: document.querySelector('#fe-title')?.value ?? null,
    }));
    say(
      'Down does not leave a finding with an edit open',
      after.hash === first && after.title === 'A title I am still writing' && !page.errors.length,
      JSON.stringify({ first, after, errors: page.errors }),
    );
    void id;
    await ctx.close();
  }

  {
    // an open edit and a half-typed closing note stay with their finding when another finding is opened
    const { ctx, page } = await open();
    await dealOnFindings(page);
    await page.click('.flagrow >> nth=1');
    await page.waitForSelector('#f-edit');
    const second = await page.evaluate(() => location.hash);
    await page.goBack();
    await page.click('.flagrow >> nth=0');
    await page.waitForSelector('#f-edit');
    const first = await page.evaluate(() => location.hash);
    await page.click('#f-edit');
    await page.fill('#fe-title', 'A title I am still writing');
    await page.fill('#fe-body', 'Ask for the step-in letter');
    await page.goto(URL + second);
    await page.waitForSelector('#f-edit');
    await page.click('#f-status');
    await page.click('.stmenu .mi:not(.on)');
    await page.fill('#fnote-text', 'Settled on the call');
    const away = await page.evaluate(() => ({ editOpen: !!document.querySelector('#fe-title') }));
    await page.goto(URL + first);
    await page.waitForSelector('#fe-title');
    const edit = await page.evaluate(() => ({
      title: document.querySelector('#fe-title').value,
      body: document.querySelector('#fe-body').innerText.trim(),
      note: !!document.querySelector('#fnote-text'),
    }));
    await page.goto(URL + second);
    await page.waitForSelector('#fnote-text');
    const note = await page.evaluate(() => document.querySelector('#fnote-text').value);
    await page.keyboard.press('Escape');
    await page.click('#f-status');
    await page.click('.stmenu .mi:not(.on)');
    await page.waitForSelector('#fnote-text');
    const afterEsc = await page.evaluate(() => document.querySelector('#fnote-text').value);
    await page.click('.fnote .btn:not(.pri)');
    await page.click('#f-status');
    await page.click('.stmenu .mi:not(.on)');
    await page.waitForSelector('#fnote-text');
    const afterCancel = await page.evaluate(() => document.querySelector('#fnote-text').value);
    await page.goto(URL + first);
    await page.waitForSelector('#fe-cancel');
    await page.click('#fe-cancel');
    await page.click('#f-edit');
    // #fe-body is the cited editor, an editable box, so its text is innerText, not a value
    const fresh = await page.evaluate(() => document.querySelector('#fe-body').innerText.trim());
    const editKept =
      edit.title === 'A title I am still writing' && edit.body === 'Ask for the step-in letter';
    const editCleared = fresh !== 'Ask for the step-in letter';
    say(
      'an open finding edit is kept on opening another finding; Cancel clears it',
      !away.editOpen && editKept && !edit.note && editCleared && !page.errors.length,
      JSON.stringify({ away, edit, fresh, errors: page.errors }),
    );
    say(
      'a half-typed closing note is kept on opening another finding and on Escape; Cancel clears it',
      note === 'Settled on the call' &&
        afterEsc === 'Settled on the call' &&
        afterCancel === '' &&
        !page.errors.length,
      JSON.stringify({ note, afterEsc, afterCancel, errors: page.errors }),
    );
    await ctx.close();
  }
  {
    const { ctx, page } = await open();
    const dealId = await dealOnFindings(page);
    const stored = 'Which agreement applies?';
    const questionId = await page.evaluate(async ([dealId, text]) => {
      await store.dispatch(store.commandNamed('CreateQuestion'), { dealId, text }, { quiet: true });
      return Object.values(store.get().questions).find((question) => question.text === text).id;
    }, [dealId, stored]);
    await page.goto(URL + '#qa-' + dealId);
    await page.waitForSelector('#qa-add');
    await page.evaluate((selectedQuestion) => store.ui({ selectedQuestion }), questionId);
    const field = page.locator('.qpanel textarea.qtext');
    const typed = '契約書を確認してください';
    await field.focus();
    await field.evaluate((box, text) => {
      box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      box.value = text;
      box.dispatchEvent(new InputEvent('input', { data: text, isComposing: true, bubbles: true }));
      box.dispatchEvent(new CompositionEvent('compositionend', { data: text, bubbles: true }));
      box.blur();
    }, typed);
    await waitForKeptDraft(page, 'edit-field', [{ key: `${questionId}:text`, need: { text: typed } }]);
    const saved = await page.evaluate((id) => store.get().questions[id].text, questionId);
    say('blur-in-the-composition-end-turn-keeps-the-candidate', saved === stored && await field.inputValue() === typed);
    await ctx.close();
  }

} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
