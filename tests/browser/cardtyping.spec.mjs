// Text typed into a finding's cards is never lost: while Save or Create Finding is still out (#32, #115); on a
// finding's page when the finding is deleted under a question being typed (#340); and in an answer's Add as question
// and Add as finding cards, which keep what was typed per answer (#51). At deal scale: a log of 2,000 questions.
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import {
  URL, findingPage as openFindingPage, holdNext, run, titleOf, titled,
} from './cardPage.mjs';
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, ok ? '' : note);
};
const browser = await launchChrome();
openOnFindings(browser);
/** A deal with a Q&A log of 2,000 questions, opened on its first finding's page. */
const findingPage = () => openFindingPage(browser);

{ // #32: text typed into a finding's edit while Save is out stays in the edit, and a second Save writes it
  const { ctx, page, fid } = await findingPage();
  const hash = await page.evaluate(() => location.hash);
  await page.click('#f-edit');
  await page.fill('#fe-title', 'Submitted title');
  await holdNext(page, 'EditFinding');
  await page.click('#fe-save');
  await page.fill('#fe-title', 'New title typed while saving');
  await page.evaluate(() => window.resume());
  await page.waitForFunction((f) => store.get().findings[f].title === 'Submitted title', fid);
  await page.waitForTimeout(200);
  const kept = await page.evaluate(() => document.querySelector('#fe-title')?.value ?? null);
  // away and back: the edit comes back from its kept draft
  await page.goto(URL + '#deals');
  await page.goto(URL + hash);
  await page.waitForSelector('#fe-title', { timeout: 5000 }).catch(() => {});
  const back = await page.evaluate(() => document.querySelector('#fe-title')?.value ?? null);
  if (back) await page.click('#fe-save');
  await page.waitForSelector('#fe-title', { state: 'detached' });
  const second = await titleOf(page, fid);
  const err = await page.evaluate(() => !!document.querySelector('#fe-err'));
  say('#32 text typed while Save is out is kept, survives leaving, and a second Save writes it',
    kept === 'New title typed while saving' && back === kept && second === kept && !err && !page.errors.length,
    JSON.stringify({ kept, back, second, err, errors: page.errors }));
  // control: nothing typed during the save closes the edit as before
  await page.click('#f-edit');
  await page.fill('#fe-title', 'Saved with nothing typed after');
  await holdNext(page, 'EditFinding');
  await page.click('#fe-save');
  await page.evaluate(() => window.resume());
  const closed = await page.waitForSelector('#fe-title', { state: 'detached', timeout: 5000 })
    .then(() => true, () => false);
  say('#32 a save with nothing typed during it still closes the edit',
    closed && await titleOf(page, fid) === 'Saved with nothing typed after' && !page.errors.length,
    JSON.stringify({ closed, errors: page.errors }));
  await ctx.close();
}

{ // #32: another PC changes the detail while Save is out; the later typing and the other PC's detail both stay
  const { ctx, page, fid } = await findingPage();
  await page.click('#f-edit');
  await page.fill('#fe-title', 'First title');
  await holdNext(page, 'EditFinding');
  await page.click('#fe-save');
  await page.fill('#fe-title', 'Second title');
  await page.evaluate(() => window.resume());
  await page.waitForFunction((f) => store.get().findings[f].title === 'First title', fid);
  const elsewhere = { by: 'jdoe', from: 'PC B' };
  await page.evaluate(([f, who]) => __peer.change(f, { body: ['Changed on the other PC.'] }, who), [fid, elsewhere]);
  await page.waitForFunction((f) => store.get().findings[f].body[0] === 'Changed on the other PC.', fid);
  await page.click('#fe-save');
  const settled = await page.waitForSelector('#fe-title', { state: 'detached', timeout: 5000 }).then(() => 'closed',
    () => 'open');
  const now = await page.evaluate((f) => store.get().findings[f], fid);
  const err = await page.evaluate(() => document.querySelector('#fe-err')?.textContent ?? '');
  const bothKept = now.title === 'Second title' && now.body[0] === 'Changed on the other PC.';
  // or, if the detail sent is taken as a clash, Save says so and the typing stays in the field
  const askedInstead = settled === 'open' && /changed elsewhere/.test(err)
    && await page.evaluate(() => document.querySelector('#fe-title').value) === 'Second title';
  say('#32 a second Save after typing during the first never overwrites another PC\'s change',
    (bothKept || askedInstead) && !page.errors.length, JSON.stringify({ settled, now, err, errors: page.errors }));
  await ctx.close();
}

{ // #115: text typed into a new finding while Create Finding is out goes to that finding, as an open edit of it
  const { ctx, page, id } = await findingPage();
  await page.goto(`${URL}#deal-${id}`);
  await page.click('#f-new');
  await page.fill('#af-title', 'Step-in period is short');
  await page.selectOption('#af-ws', 'Legal');
  await page.fill('#af-body', 'The direct agreement gives 20 days.');
  await holdNext(page, 'CreateFinding');
  await page.click('#af-create');
  await page.fill('#af-title', 'Step-in period is too short');
  await page.fill('#af-body', 'The direct agreement gives 20 days; lenders asked for 60.');
  await page.evaluate(() => window.resume());
  await page.waitForSelector('#fe-title', { timeout: 5000 }).catch(() => {});
  const made = await titled(page, id, 'Step-in period is short');
  const opened = await page.evaluate(() => ({
    hash: location.hash, title: document.querySelector('#fe-title')?.value ?? null,
    body: document.querySelector('#fe-body')?.innerText.trim() ?? null, form: !!document.querySelector('#af-title'),
  }));
  const onIt = made.length === 1 && opened.hash.endsWith(made[0].id);
  say('#115 the finding is made as sent, and its page opens in Edit with what was typed since',
    onIt && opened.title === 'Step-in period is too short'
    && opened.body === 'The direct agreement gives 20 days; lenders asked for 60.' && !page.errors.length,
    JSON.stringify({ made: made.length, opened, errors: page.errors }));
  if (onIt) await page.click('#fe-save');
  await page.waitForSelector('#fe-title', { state: 'detached', timeout: 5000 }).catch(() => {});
  const after = made.length ? await page.evaluate((f) => store.get().findings[f], made[0].id) : null;
  const all = await page.evaluate((d) => Object.values(store.get().findings).filter((f) => f.dealId === d).length, id);
  // a new form on the Findings page starts empty: the later text went to the finding, not back into the form
  await page.goto(`${URL}#deal-${id}`);
  await page.click('#f-new');
  const fresh = await page.evaluate(() => document.querySelector('#af-title').value);
  say('#115 one Save puts the later text on that same finding, and no second finding is made',
    after?.title === 'Step-in period is too short'
    && after.body.join() === 'The direct agreement gives 20 days; lenders asked for 60.'
    && all === 4 && fresh === '' && !page.errors.length,
    JSON.stringify({ after: after && { title: after.title, body: after.body }, all, fresh, errors: page.errors }));
  // control: nothing typed during Create closes the form on the Findings page, as before
  await page.fill('#af-title', 'Deposit not posted');
  await page.selectOption('#af-ws', 'Tax');
  await page.click('#af-create');
  await page.waitForSelector('#af-title', { state: 'detached', timeout: 5000 }).catch(() => {});
  const stayed = await page.evaluate(() => ({ hash: location.hash, form: !!document.querySelector('#af-title') }));
  say('#115 a Create with nothing typed during it closes the form and stays on Findings',
    stayed.hash === `#deal-${id}` && !stayed.form && (await titled(page, id, 'Deposit not posted')).length === 1,
    JSON.stringify(stayed));
  await ctx.close();
}

{ // #340: a question being typed on a finding's page stays in sight, kept and editable, when the finding is deleted
  const { ctx, page, id, fid } = await findingPage();
  await page.click('#f-ask');
  await page.fill('#f-ask-text', 'Half-typed question');
  await run(page, 'DeleteFinding', { dealId: id, findingId: fid });
  await page.waitForSelector('#gone');
  const seen = () => page.evaluate(() => ({
    text: document.querySelector('#f-ask-text')?.value ?? null,
    logOff: document.querySelector('#f-ask-log')?.disabled ?? null,
    why: document.querySelector('#f-ask-log')?.title ?? null,
    linked: document.querySelector('.clink')?.textContent ?? null,
  }));
  const deleted = await seen();
  if (deleted.text !== null) await page.fill('#f-ask-text', 'Half-typed question, finished after the delete');
  await page.reload();
  await page.waitForSelector('#gone');
  const reloaded = await seen();
  await page.click('#gone-restore');
  await page.waitForSelector('#f-edit');
  const restored = await page.evaluate(() => document.querySelector('#f-ask-text')?.value ?? null);
  say('#340 a question being typed stays in sight on the deleted finding\'s page, and Restore brings it back',
    deleted.text === 'Half-typed question' && deleted.logOff && deleted.why === 'This finding was deleted'
    && /^Linked to “.+”$/.test(deleted.linked) && reloaded.text === 'Half-typed question, finished after the delete'
    && restored === reloaded.text && !page.errors.length,
    JSON.stringify({ deleted, reloaded, restored, errors: page.errors }));
  // deleted on another PC without seeing this one: the finding shows its two versions, and the question stays in sight
  await page.evaluate((f) => __peer.remove(f, { by: 'jdoe', from: 'PC B' }), fid);
  await page.waitForFunction((f) => !!store.get().conflicts[f], fid);
  await page.waitForTimeout(300);
  const twoVersions = await seen();
  if (twoVersions.text !== null) await page.click('#f-ask-cancel');
  const cleared = await seen();
  // deleted with nothing being typed: the page that says so shows no card
  const other = await page.evaluate(([d, f]) => Object.values(store.get().findings)
    .find((x) => x.dealId === d && x.id !== f).id, [id, fid]);
  await page.goto(`${URL}#finding-${id}-${other}`);
  await page.waitForSelector('#f-edit');
  await run(page, 'DeleteFinding', { dealId: id, findingId: other });
  await page.waitForSelector('#gone');
  const none = await seen();
  say('#340 in two versions the question stays in sight; Cancel clears it; nothing typed shows no card',
    twoVersions.text === restored && cleared.text === null && none.text === null && !page.errors.length,
    JSON.stringify({ twoVersions, cleared, none, errors: page.errors }));
  await ctx.close();
}

{ // #32, #115: a title sent with a space at its end still lets the next Save through; Cancel during a save lets go
  const { ctx, page, id, fid } = await findingPage();
  const hash = await page.evaluate(() => location.hash);
  await page.click('#f-edit');
  await page.fill('#fe-title', 'Capacity shortfall ');
  await holdNext(page, 'EditFinding');
  await page.click('#fe-save');
  await page.fill('#fe-title', 'Capacity shortfall against the base case');
  await page.evaluate(() => window.resume());
  await page.waitForFunction((f) => store.get().findings[f].title === 'Capacity shortfall', fid);
  await page.waitForTimeout(200);
  await page.click('#fe-save');
  await page.waitForSelector('#fe-title', { state: 'detached', timeout: 5000 }).catch(() => {});
  const editErr = await page.evaluate(() => document.querySelector('#fe-err')?.textContent ?? '');
  const edited = await titleOf(page, fid);
  await page.goto(`${URL}#deal-${id}`);
  await page.click('#f-new');
  await page.fill('#af-title', 'Step-in period ');
  await page.selectOption('#af-ws', 'Legal');
  await holdNext(page, 'CreateFinding');
  await page.click('#af-create');
  await page.fill('#af-title', 'Step-in period is short');
  await page.evaluate(() => window.resume());
  await page.waitForSelector('#fe-title', { timeout: 5000 }).catch(() => {});
  if (await page.$('#fe-save')) await page.click('#fe-save');
  await page.waitForSelector('#fe-title', { state: 'detached', timeout: 5000 }).catch(() => {});
  const createErr = await page.evaluate(() => document.querySelector('#fe-err')?.textContent ?? '');
  const made = await titled(page, id, 'Step-in period is short');
  say('#32 #115 a title sent with a space at its end: the next Save writes what was typed since, unrefused',
    edited === 'Capacity shortfall against the base case' && !editErr && made.length === 1 && !createErr
    && !page.errors.length, JSON.stringify({ edited, editErr, made: made.length, createErr, errors: page.errors }));
  // Cancel while the save is out: the save lands as sent, and what was typed since is let go, as Cancel says
  await page.goto(URL + hash);
  await page.click('#f-edit');
  await page.fill('#fe-title', 'Sent before Cancel');
  await holdNext(page, 'EditFinding');
  await page.click('#fe-save');
  await page.fill('#fe-title', 'Typed then cancelled');
  await page.click('#fe-cancel');
  await page.evaluate(() => window.resume());
  await page.waitForFunction((f) => store.get().findings[f].title === 'Sent before Cancel', fid);
  await page.waitForTimeout(300);
  await page.goto(`${URL}#deal-${id}`);
  await page.goto(URL + hash);
  await page.waitForSelector('#f-edit');
  const reopened = await page.evaluate(() => !!document.querySelector('#fe-title'));
  say('#32 Cancel during a save lets go of what was typed since', !reopened && !page.errors.length,
    JSON.stringify({ reopened, errors: page.errors }));
  // Cancel during a save, then Edit again and type: the old save landing leaves the new edit alone
  await page.click('#f-edit');
  await page.fill('#fe-title', 'Sent, then cancelled');
  await holdNext(page, 'EditFinding');
  await page.click('#fe-save');
  await page.click('#fe-cancel');
  await page.click('#f-edit');
  await page.fill('#fe-title', 'Typed in the edit opened again');
  await page.evaluate(() => window.resume());
  await page.waitForFunction((f) => store.get().findings[f].title === 'Sent, then cancelled', fid);
  await page.waitForTimeout(300);
  const fresh = await page.evaluate(() => document.querySelector('#fe-title')?.value ?? null);
  await page.click('#fe-cancel').catch(() => {});
  // Escape during a save, Edit again (the later typing is back), let it land, type more: Save is not refused
  await page.click('#f-edit');
  await page.fill('#fe-title', 'Escape A');
  await holdNext(page, 'EditFinding');
  await page.click('#fe-save');
  await page.fill('#fe-title', 'Escape B');
  await page.keyboard.press('Escape');
  await page.click('#f-edit');
  const back = await page.evaluate(() => document.querySelector('#fe-title').value);
  await page.evaluate(() => window.resume());
  await page.waitForFunction((f) => store.get().findings[f].title === 'Escape A', fid);
  await page.fill('#fe-title', 'Escape C');
  await page.click('#fe-save');
  await page.waitForSelector('#fe-title', { state: 'detached', timeout: 5000 }).catch(() => {});
  const err = await page.evaluate(() => document.querySelector('#fe-err')?.textContent ?? '');
  const saved = await titleOf(page, fid);
  say('#32 an edit opened again during a save keeps its typing, and its Save is not refused',
    fresh === 'Typed in the edit opened again' && back === 'Escape B' && saved === 'Escape C' && !err
    && !page.errors.length, JSON.stringify({ fresh, back, saved, err, errors: page.errors }));
  await ctx.close();
}

await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
