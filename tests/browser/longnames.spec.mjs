import { createDeal } from './createDeal.mjs';
// Long and messy file names: always one line, start and end visible, full name in a tooltip,
// one slide through on hover or on open, and nothing else on the row pushed out or wrapped.
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;
const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, note);
};
const browser = await launchChrome();
openOnFindings(browser);
const SHOTS = process.env.SHOTS || '';
const BASE = '4.2.1.17 Project Proseware - Senior Credit Agreement (Execution Version) - Lenders Counsel Comments 2026-10-14 v7 ';
const A = BASE + 'CLEAN.pdf', B = BASE + 'REDLINE.pdf';
const HASH = 'a3f9c2e17b5d4406998e1f20c7b6aa51d0e4c2e17b5d4406998e1f20c7-FINAL-FINAL-v12(1).PDF';
const DIRTY = 'Direct agreement\r\n(lenders)\tSIGNED\u0000 copy - do not use - superseded by the version in folder 4.3.pdf';
const HUGE = 'Minutes ' + 'of the adjourned meeting of the board '.repeat(12) + 'final.docx';
/** waits until the reading bar's name has finished sliding (rejects after 6 s) */
const slideEnds = (page) => page.waitForFunction(() => !document.querySelector('.docnav .docnm.run'), null,
  { timeout: 6000 });
async function setup(w, h, scheme, extra = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, ...extra }); const page = await ctx.newPage(); page.errors = []; page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL);
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  await createDeal(page, 'Proseware');
  await page.waitForSelector('.dtabs');
  const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
  const [f1, f2] = await page.evaluate(async ([dealId, A, B, HASH, DIRTY, HUGE]) => {
    const now = new Date().toISOString(); const repo = store.services.repo; const ids = ['f_01HZZZZZZZZZZZZZZZZZZZZZZ8', 'f_01HZZZZZZZZZZZZZZZZZZZZZZ9'];
    const mk = (id, code, title, body, sources) => ({ id, dealId, rev: 0, createdAt: now, updatedAt: now, code, title,
      workstream: 'Legal', status: 'open', raisedAt: now, body, sources, origin: 'ai', note: '', reviewed: null,
      updated: false });
    await repo.transaction({ writes: [
      { kind: 'finding', id: ids[0], data: mk(ids[0], 'K-01', 'Lock-up ratio differs between the clean and redline drafts', ['The clean draft sets the lock-up at 1.25x. [1] The redline shows 1.30x struck through. [2]'], [{ doc: A, loc: 'p. 142', docId: 'doc_a' }, { doc: B, loc: 'p. 143', docId: 'doc_b' }]), expectedRev: null },
      { kind: 'finding', id: ids[1], data: mk(ids[1], 'K-02', 'Three files with names that are not clean', ['A scanned copy has no readable name. [1] A second has line breaks in its name. [2] A third has a very long one. [3]'], [{ doc: HASH, loc: 'p. 3', docId: 'doc_h' }, { doc: DIRTY, loc: 'p. 1', docId: 'doc_d' }, { doc: HUGE, loc: 'p. 12', docId: 'doc_x' }]), expectedRev: null },
    ], index: { dealId, add: ids.map((id) => ({ kind: 'finding', id })) } });
    localStorage.setItem('dil/mock/cached', JSON.stringify(['doc_a', 'doc_h'])); return ids;
  }, [id, A, B, HASH, DIRTY, HUGE]);
  return { ctx, page, id, f1, f2 };
}
const box = (page, sel) => page.evaluate((sel) => { const b = document.querySelector(sel)?.getBoundingClientRect(); return b && { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom }; }, sel);
// what a name looks like at rest: is the start cut with an ellipsis, is the end whole, is it one line
const nameState = (page, sel) => page.evaluate((sel) => [...document.querySelectorAll(sel)].map((el) => { const h = el.querySelector('.dnh'), t = el.querySelector('.dnt'), r = el.getBoundingClientRect(); const tr = t?.getBoundingClientRect(); return { cut: h.scrollWidth > h.clientWidth + 1, end: t?.textContent ?? '', endWhole: !t || (tr.right <= r.right + 1 && tr.width > 0), oneLine: r.height < 24, text: el.textContent, run: el.classList.contains('run') }; }), sel);

for (const [w, h] of [[1280, 736], [1024, 640]]) {
  const { ctx, page, id, f1, f2 } = await setup(w, h, 'light');
  const T = `${w}:`;
  // ---- the hover on a cited phrase
  await page.goto(`${URL}#finding-${id}-${f1}`); await page.reload(); await page.waitForSelector('.opening .ref .rb'); await page.waitForTimeout(400);
  await page.hover('.opening .ref .rb'); await page.waitForSelector('.opening .ref:hover .pop', { state: 'visible' }); await page.waitForTimeout(350);
  const pop = (await nameState(page, '.opening .ref:hover .pop .docnm'))[0];
  const popRow = await page.evaluate(() => { const p = document.querySelector('.opening .ref:hover .pop'); const i = p.querySelector('i.psrc'); const loc = i.querySelector('.loc').getBoundingClientRect(); const pr = p.getBoundingClientRect(); return { loc: i.querySelector('.loc').textContent, locInside: loc.right <= pr.right - 8, rowH: i.getBoundingClientRect().height, mark: !!i.querySelector('.cmark') }; });
  // the space where the name is split ends its start, so the end shown after "…" starts with the word itself
  say(T + 'hover-shows-start-and-end-on-one-line', pop.cut && pop.end === 'v7 CLEAN.pdf' && pop.endWhole && pop.oneLine && pop.text === A, JSON.stringify(pop));
  say(T + 'hover-keeps-the-page-number', popRow.loc === ' · p. 142' && popRow.locInside && popRow.rowH < 24 && popRow.mark, JSON.stringify(popRow));
  if (SHOTS && w === 1280) { const b = await box(page, '.opening .ref:hover .pop'); await page.screenshot({ path: `${SHOTS}/ln-pop-light.png`, clip: { x: b.x - 14, y: b.y - 34, width: b.w + 28, height: b.h + 48 } }); }
  // ---- reading bar: one line, under the page, clear of the conversation column; slides once on open
  await page.click('.opening .ref .rb'); await page.waitForSelector('#doc-close', { state: 'attached' });
  const ranOnOpen = await page.waitForSelector('.docnav .docnm.run', { timeout: 3000 }).then(() => true).catch(() => false);
  const endShown = await page.waitForFunction(() => { const el = document.querySelector('.docnav .docnm.run'); if (!el) return false; const i = el.querySelector('.dni').getBoundingClientRect(), r = el.getBoundingClientRect(); return i.right <= r.right + 1.5; }, null, { timeout: 5000 }).then(() => true).catch(() => false);
  const t0 = Date.now();
  await slideEnds(page).catch(() => {});
  const restAgain = (await nameState(page, '.docnav .docnm'))[0];
  say(T + 'reading-bar-slides-once-on-open-then-rests', ranOnOpen && endShown && !restAgain.run && restAgain.cut && restAgain.end === 'v7 CLEAN.pdf', JSON.stringify({ ranOnOpen, endShown, restAgain, settleMs: Date.now() - t0 }));
  await page.waitForTimeout(1500);
  say(T + 'it-does-not-start-again-by-itself', !(await page.$('.docnav .docnm.run')));
  const geo = await page.evaluate(() => {
    const nav = document.querySelector('.docnav').getBoundingClientRect();
    const col = document.querySelector('#view .chat').getBoundingClientRect();
    const bounds = (selector) => document.querySelector('.docnav ' + selector).getBoundingClientRect();
    const hit = (selector) => {
      const element = document.querySelector('.docnav ' + selector);
      const box = element.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return element === top || element.contains(top);
    };
    return {
      navH: Math.round(nav.height), left: Math.round(nav.left), right: Math.round(nav.right),
      colRight: Math.round(col.right), vw: innerWidth,
      locH: Math.round(bounds('.loc').height), cntH: Math.round(bounds('.cnt').height),
      prev: hit('#doc-prev'), next: hit('#doc-next'), close: hit('#doc-close'),
    };
  });
  say(T + 'reading-bar-one-line-clear-of-the-conversation',
    geo.navH <= 46 && geo.left >= geo.colRight && geo.right <= geo.vw - 8
    && geo.locH < 22 && geo.cntH < 22 && geo.prev && geo.next && geo.close, JSON.stringify(geo));
  if (SHOTS && w === 1280) { const b = await box(page, '.docnav'); await page.screenshot({ path: `${SHOTS}/ln-nav-light.png`, clip: { x: b.x - 14, y: b.y - 12, width: b.w + 28, height: b.h + 24 } }); }
  // ---- hovering the name: tooltip with the full name, and one slide; leaving stops both
  await page.hover('.docnav .docnm'); await page.waitForSelector('.tip', { timeout: 2000 });
  // measured once it has lifted into place, not part-way through its entrance
  await page.waitForFunction(() => {
    const lifts = document.querySelector('.tip')?.getAnimations() ?? [];
    return lifts.every((lift) => lift.playState === 'finished');
  });
  const tip = await page.evaluate(() => { const t = document.querySelector('.tip'); const cs = getComputedStyle(t); const r = t.getBoundingClientRect(); const a = document.querySelector('.docnav .docnm').getBoundingClientRect(); const m = /rgba?\(([^)]+)\)/.exec(cs.backgroundColor)[1].split(',').map(parseFloat); return { text: t.textContent, role: t.getAttribute('role'), alpha: m.length > 3 ? m[3] : 1, inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, clearOfName: r.bottom <= a.top || r.top >= a.bottom, running: !!document.querySelector('.docnav .docnm.run') }; });
  say(T + 'hover-shows-the-full-name-in-a-tooltip', tip.text === A && tip.role === 'tooltip' && tip.alpha === 1 && tip.inside && tip.clearOfName && tip.running, JSON.stringify(tip));
  // the name holds still under the pointer through the slide and after it, so its tooltip stays
  const nameBox = () => page.evaluate(() => {
    const r = document.querySelector('.docnav .docnm').getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), tip: !!document.querySelector('.tip') };
  });
  const during = await nameBox();
  const ended = await slideEnds(page).then(() => true, () => false);
  const after = await nameBox();
  const still = ended && during.left === after.left && during.right === after.right && after.tip;
  say(T + 'the-name-stays-under-the-pointer', still, JSON.stringify({ ended, during, after }));
  if (SHOTS && w === 1280) { const b = await box(page, '.docnav'); const t = await box(page, '.tip'); await page.waitForTimeout(250); await page.screenshot({ path: `${SHOTS}/ln-tip-light.png`, clip: { x: Math.min(b.x, t.x) - 14, y: t.y - 12, width: Math.max(b.r, t.r) - Math.min(b.x, t.x) + 28, height: b.b - t.y + 24 } }); }
  await page.mouse.move(w / 2, 200); await page.waitForTimeout(150);
  say(T + 'leaving-stops-the-slide-and-the-tooltip', !(await page.$('.tip')) && !(await page.$('.docnav .docnm.run')));
  // ---- the document list: both drafts on one line each, and you can tell them apart
  await page.click('#doc-menu'); await page.waitForSelector('.docmenu');
  const menu = await nameState(page, '.docmenu .dm-r .docnm');
  const menuFit = await page.evaluate(() => { const m = document.querySelector('.docmenu').getBoundingClientRect(); return [...document.querySelectorAll('.docmenu .dm-r')].every((g) => g.getBoundingClientRect().right <= m.right && g.getBoundingClientRect().height < 36); });
  const centered = await page.evaluate(() => {
    const m = document.querySelector('.docmenu').getBoundingClientRect(),
      n = document.querySelector('.docnav').getBoundingClientRect();
    return {
      off: Math.round(Math.abs((m.left + m.right) / 2 - (n.left + n.right) / 2)),
      inside: m.left >= 0 && m.right <= innerWidth && m.top >= 0,
    };
  });
  say(
    T + 'document-list-centered-on-the-bar-and-on-screen',
    centered.off <= 2 && centered.inside,
    JSON.stringify(centered),
  );
  say(T + 'document-list-tells-the-two-drafts-apart', menu.length === 2 && menu.every((m) => m.cut && m.endWhole && m.oneLine) && menu[0].end === 'v7 CLEAN.pdf' && menu[1].end === 'v7 REDLINE.pdf' && menuFit, JSON.stringify(menu.map((m) => m.end)));
  if (SHOTS && w === 1280) { const b = await box(page, '.docmenu'); await page.screenshot({ path: `${SHOTS}/ln-menu-light.png`, clip: { x: b.x - 14, y: b.y - 12, width: b.w + 28, height: b.h + 24 } }); }
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('.docpanel'));
  // ---- names that are not clean
  await page.goto(`${URL}#finding-${id}-${f2}`); await page.waitForSelector('.opening .ref .rb'); await page.waitForTimeout(300);
  await page.click('.opening .ref .rb'); await page.waitForSelector('#doc-close', { state: 'attached' }); await page.waitForTimeout(400); await page.click('#doc-menu'); await page.waitForSelector('.docmenu');
  const dirty = await nameState(page, '.docmenu .dm-r .docnm');
  const dirtyFit = await page.evaluate(() => { const m = document.querySelector('.docmenu').getBoundingClientRect(); return [...document.querySelectorAll('.docmenu .dm-r')].every((g) => { const r = g.getBoundingClientRect(); return r.right <= m.right && r.height < 36; }) && m.right <= innerWidth && m.height < innerHeight; });
  say(T + 'no-word-break-keeps-last-18-characters', dirty[0].cut && dirty[0].end === HASH.slice(-18) && dirty[0].endWhole && dirty[0].oneLine, JSON.stringify(dirty[0]));
  say(T + 'line-breaks-and-control-characters-stay-on-one-line', dirty[1].oneLine && dirty[1].endWhole && !/[\r\n\t\u0000]/.test(dirty[1].text) && dirty[1].text.startsWith('Direct agreement (lenders) SIGNED'), JSON.stringify(dirty[1]));
  const dbg = await page.evaluate(() => { const m = document.querySelector('.docmenu').getBoundingClientRect(); return { menu: [Math.round(m.left), Math.round(m.right), Math.round(m.top), Math.round(m.height)], vw: innerWidth, vh: innerHeight, grps: [...document.querySelectorAll('.docmenu .dm-r')].map((g) => { const r = g.getBoundingClientRect(); return [Math.round(r.right), Math.round(r.height)]; }) }; });
  say(T + 'a-very-long-name-does-not-stretch-anything', dirty[2].oneLine && dirty[2].cut && dirty[2].endWhole && dirtyFit, JSON.stringify({ end: dirty[2].end, dirtyFit, dbg }));
  if (SHOTS && w === 1280) { const b = await box(page, '.docmenu'); await page.screenshot({ path: `${SHOTS}/ln-dirty-light.png`, clip: { x: b.x - 14, y: b.y - 12, width: b.w + 28, height: b.h + 24 } }); }
  // too long to slide through readably: no slide, the tooltip still has it, capped in height
  const huge = page.locator('.docmenu .dm-r .docnm').nth(2); await huge.hover(); await page.waitForSelector('.tip', { timeout: 2000 });
  const hugeTip = await page.evaluate(() => { const t = document.querySelector('.tip').getBoundingClientRect(); return { h: Math.round(t.height), inside: t.left >= 0 && t.right <= innerWidth && t.top >= 0 && t.bottom <= innerHeight, run: !!document.querySelectorAll('.docmenu .docnm.run').length }; });
  say(T + 'too-long-to-slide-shows-the-tooltip-only', hugeTip.h <= 130 && hugeTip.inside && !hugeTip.run, JSON.stringify(hugeTip));
  await page.keyboard.press('Escape');
  say(T + 'no-page-errors', page.errors.length === 0, JSON.stringify(page.errors));
  await ctx.close();
}

// Windows set to show no animations: nothing slides, the tooltip still works
{ const { ctx, page, id, f1 } = await setup(1280, 736, 'dark', { reducedMotion: 'reduce' });
  await page.goto(`${URL}#finding-${id}-${f1}`); await page.reload(); await page.waitForSelector('.opening .ref .rb'); await page.waitForTimeout(300);
  await page.click('.opening .ref .rb'); await page.waitForSelector('#doc-close', { state: 'attached' }); await page.waitForTimeout(1500);
  const ranOnOpen = !!(await page.$('.docnav .docnm.run'));
  await page.hover('.docnav .docnm'); await page.waitForSelector('.tip', { timeout: 2000 }); await page.waitForTimeout(500);
  say('reduced-motion-no-slide-tooltip-still', !ranOnOpen && !(await page.$('.docnav .docnm.run')) && (await page.textContent('.tip')) === A);
  if (SHOTS) { const b = await box(page, '.docnav'); const t = await box(page, '.tip'); await page.screenshot({ path: `${SHOTS}/ln-tip-dark.png`, clip: { x: Math.min(b.x, t.x) - 14, y: t.y - 12, width: Math.max(b.r, t.r) - Math.min(b.x, t.x) + 28, height: b.b - t.y + 24 } }); await page.mouse.move(600, 200); await page.click('#doc-menu'); await page.waitForSelector('.docmenu'); const m = await box(page, '.docmenu'); await page.screenshot({ path: `${SHOTS}/ln-menu-dark.png`, clip: { x: m.x - 14, y: m.y - 12, width: m.w + 28, height: m.h + 24 } }); }
  await ctx.close(); }

{ // a deal named in Arabic keeps the start of its name when cut, and Hebrew or Arabic questions run right to left
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 736 } }); const page = await ctx.newPage(); page.errors = []; page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL);
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  await createDeal(page,
    'مشروع الرياح البحرية الكبير في شمال البحر مع شركاء متعددين ومقرضين دوليين');
  await page.waitForSelector('.dtabs');
  const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
  await page.evaluate(async (d) => { await store.dispatch(store.commandNamed('CreateQuestion'), { dealId: d, text: 'מה יחס הנעילה שהוסכם?', workstream: 'Legal' }); }, id);
  await page.goto(URL + '#qa-' + id); await page.waitForSelector('.md .li .q');
  const q = await page.evaluate(() => Object.values(store.get().questions)[0].id); await page.evaluate((q) => store.ui({ selectedQuestion: q }), q); await page.waitForSelector('.qpanel textarea.qtext');
  const got = await page.evaluate(() => ({
    title: getComputedStyle(document.querySelector('h1.ttl')).direction,
    rail: getComputedStyle(document.querySelector('.dealrow .dn1')).direction,
    cell: getComputedStyle(document.querySelector('.md .li .q')).direction,
    field: document.querySelector('.qpanel textarea.qtext').matches(':dir(rtl)'),
  }));
  say('right-to-left names and text', got.title === 'rtl' && got.rail === 'rtl' && got.cell === 'rtl' && got.field && page.errors.length === 0, JSON.stringify({ got, errors: page.errors }));
  await ctx.close(); }

await browser.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
