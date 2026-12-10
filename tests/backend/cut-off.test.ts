// @vitest-environment node
// Replies cut off at the service's output limit, and requests refused as too long (decisions: Cut-off output).
// A deployment may cut a reply off at a limit the app cannot know, with or without saying so: the stand-in
// here cuts every reply longer than `cap` characters, either flagged as a connector flags it (`code: 'cutoff'`, with the
// text before the cut) or silently (the text before the cut, as if whole). Nothing cut short is shown or written, what came
// back whole is kept, and the rest is asked again in smaller parts. Tested at deal scale.
import { citedFromModel } from '../../src/domain/cite';
import { SERVICE, control } from '../../src/control';
import { describe, it, expect, vi } from 'vitest';
import { setup, doc, deal, finding, itemsIn, OK, Mem, val, type Call, nth, recordMatches } from './reviewKit';
import { failureLog } from '../../src/backend/failureLog';
import { classify, isGenericRefusal } from '../../src/backend/modelError';
import { quotedPage } from './citedReplyKit';
import { cutOff, tooLong, TOO_LONG_REPLY, CUT_BEFORE_IT, UNREACHED, UNUSABLE_ON_IT } from '../../src/backend/limits';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

import { oversizedNotices, unitRefusals } from '../../src/backend/checklistLosses';
import { checklistRun } from '../../src/backend/checklistRunState';
import {
  readChecklistHandfuls, readRequiredChecklistHandful, readOwnGroup, type Seen,
} from '../../src/backend/ownReads';

function readHandfuls(
  rows: Parameters<typeof readChecklistHandfuls>[0],
  docs: Parameters<typeof readChecklistHandfuls>[1],
  { explicit, losses = new Map(), ...read }:
    Omit<Parameters<typeof readChecklistHandfuls>[2], 'losses'>
    & { explicit: boolean; losses?: Parameters<typeof readChecklistHandfuls>[2]['losses'] },
) {
  return explicit
    ? readRequiredChecklistHandful(rows, docs, { ...read, losses }, read.planned)
    : readChecklistHandfuls(rows, docs, { ...read, losses });
}

it.each([
  ['retains the ordered suffix after splitting a checklist part', true],
  ['does not send the planned candidate suffix after a leading pass', false],
  ['retries a cut-off suffix without replaying the completed lead', true, true],
])('%s', async (_name, explicit, cutOnce = false) => {
  const [finished, continuing] = items(2);
  const clean = doc(3, 'Agreement.pdf');
  const pair = doc(4, 'Agreement blackline.pdf');
  const calls: string[][] = [];
  let cut = false;
  const leading: Seen = explicit ? { kind: 'none', need: 'Leading evidence' } : { kind: 'ok', where: [] };
  const seen = await readHandfuls([finished, continuing], [FA, clean, pair], {
    room: { items: Infinity, docs: Infinity, stuck: 0 },
    clean: new Map([[pair.docId, clean]]),
    planned: new Map([[finished.id, new Set([FA.docId])], [continuing.id, new Set([FA.docId, pair.docId])]]),
    explicit,
    model: 'standard',
    check: async (rows, using, earlier?: ReadonlyMap<string, Seen>) => {
      calls.push(using.map(({ name }) => name));
      if (using.length === 3) throw tooLong('input does not fit');
      if (using.includes(pair)) {
        expect(rows).toEqual([continuing]);
        expect(earlier?.get(continuing.id)).toEqual(leading);
        if (cutOnce && !cut) {
          cut = true;
          return Object.assign(new Map(), { cut: [continuing] });
        }
      }
      const reply: Seen = using[0] === FA ? leading : { kind: 'none', need: 'Suffix' };
      return new Map(rows.map(({ id }) => [id, reply]));
    },
    remember: () => {},
    sizeOf: (rows) => rows.length,
    isolate: async () => new Map(),
    keepRefusal: (error) => { throw error; },
  });
  expect(calls).toEqual([
    [FA.name, clean.name, pair.name], [FA.name],
    ...(explicit ? [[clean.name, pair.name]] : []),
    ...(cutOnce ? [[clean.name, pair.name]] : []),
  ]);
  expect(seen.get(continuing.id)).toEqual(explicit ? { kind: 'none', need: 'Suffix' } : leading);
});

it('does not replay an unread suffix already attempted by the checklist queue', async () => {
  const [item] = items(1);
  const docs = [FA, TS];
  const readFor = new Map<string, Set<string>>();
  const calls: string[][] = [];
  await readOwnGroup({ items: [item], docs }, new Map([[item.id, docs]]), readFor, async (_rows, using) => {
    calls.push(using.map(({ docId }) => docId));
    readFor.set(item.id, new Set([FA.docId]));
    return new Map([[item.id, { kind: 'none', need: 'More evidence' }]]);
  });
  expect(calls).toEqual([[FA.docId, TS.docId]]);
});

it.each([
  ['continues a viable suffix after a terminal oversized comparison', false],
  ['continues both origins on usable units after an attributed oversized pair', true],
])('%s', async (_name, mixed) => {
  const [finished, continuing, candidate] = items(3);
  const suffix = mixed ? [continuing, candidate] : [continuing];
  const clean = doc(3, 'Agreement.pdf');
  const pair = doc(4, 'Agreement blackline.pdf');
  const original = Object.assign(tooLong('provider input limit'), { provider: 'claude', model: 'standard' });
  const calls: string[][] = [];
  const failures: unknown[] = [];
  const losses = new Map();
  const seen = await checklistRun.run({ losses, keep: () => {} }, () =>
    readHandfuls([finished, ...suffix], [FA, clean, pair, TS], {
      dealId: 'd1', losses,
      room: { items: Infinity, docs: Infinity, stuck: 0 },
      clean: new Map([[pair.docId, clean]]),
      planned: new Map([
        [finished.id, new Set([FA.docId])],
        [continuing.id, new Set([FA.docId, pair.docId, TS.docId])],
        [candidate.id, new Set([FA.docId, TS.docId])],
      ]),
      explicit: true,
      model: 'standard',
      check: async (rows, using, earlier) => {
        calls.push(using.map(({ name }) => name));
        if (using.includes(pair)) throw original;
        if (using.includes(TS)) {
          expect(rows).toEqual(suffix);
          for (const { id } of rows) expect(earlier.get(id)).toEqual({ kind: 'none', need: 'Leading evidence' });
        }
        const need = using.includes(TS) ? 'Suffix evidence' : 'Leading evidence';
        return new Map(rows.map(({ id }) => [
          id, id === finished.id ? { kind: 'ok', where: [] } : { kind: 'none', need },
        ]));
      },
      remember: () => {},
      sizeOf: (rows) => rows.length,
      isolate: async () => new Map(),
      keepRefusal: (error) => failures.push(error),
    }));
  expect(calls).toEqual([
    [FA.name, clean.name, pair.name, TS.name], [FA.name, clean.name, pair.name],
    [FA.name], [clean.name, pair.name], [TS.name],
  ]);
  expect(seen.get(finished.id)?.kind).toBe('ok');
  for (const { id } of suffix) expect(seen.get(id)).toEqual({ kind: 'none', need: 'Suffix evidence' });
  expect(oversizedNotices(losses, 'd1', 'unsent-row')).toEqual([]);
  expect(oversizedNotices(losses, 'd1', continuing.id)).toEqual([
    `claude (standard): ${clean.name}, ${pair.name}: too long to send: provider input limit`,
  ]);
  expect(failures).toEqual([expect.objectContaining({
    code: 'doctoolong', message: `${clean.name}, ${pair.name}: too long to send`, cause: original,
  })]);
});

it.each([
  ['scopes terminal refusal to the model and ordered comparison unit', 'standard'],
  ['caches a refusal reported by a repair model under the dispatch model', 'repair-route'],
])('%s', async (_name, requestedModel) => {
  const [item] = items(1);
  const clean = doc(3, 'Agreement.pdf');
  const first = doc(4, 'Agreement blackline.pdf');
  const second = doc(5, 'Alternative blackline.pdf');
  const losses = new Map();
  const calls: string[][] = [];
  const logged: unknown[] = [];
  const tooBig = Object.assign(tooLong('provider limit'), { provider: 'claude', model: 'standard' });
  const generic = classify({ provider: 'claude', status: 403, text: 'Account blocked' });
  const run = (model: string, comparison: typeof first, named = true) => readHandfuls(
    [item], [clean, comparison], {
      model, dealId: 'd1', losses, explicit: named, room: { items: 1, docs: Infinity, stuck: 0 },
      clean: new Map([[comparison.docId, clean]]),
      planned: new Map([[item.id, new Set([comparison.docId])]]),
      sizeOf: () => 1,
      isolate: async () => new Map(),
      remember: () => {},
      keepRefusal: (error) => logged.push(error),
      check: async (_rows, using) => {
        calls.push([model, ...using.map(({ name }) => name)]);
        if (model === requestedModel && comparison === first) throw tooBig;
        if (model === 'generic') throw generic;
        return new Map([[item.id, { kind: 'ok', where: [] }]]);
      },
    },
  );
  await checklistRun.run({ losses, keep: () => {} }, async () => {
    const initial = await run(requestedModel, first);
    expect(await run(requestedModel, first)).toEqual(initial);
    if (requestedModel !== 'standard') expect((await run('standard', first)).get(item.id)?.kind).toBe('ok');
    expect((await run('standard', second, false)).get(item.id)?.kind).toBe('ok');
    expect((await run('thorough', first)).get(item.id)?.kind).toBe('ok');
    if (requestedModel !== 'standard') {
      expect((await run(requestedModel, second)).get(item.id)?.kind).toBe('ok');
    }
    await run('generic', second);
    await run('generic', second);
  });
  expect(calls).toEqual([
    [requestedModel, clean.name, first.name],
    ...(requestedModel === 'standard' ? [] : [['standard', clean.name, first.name]]),
    ['standard', clean.name, second.name],
    ['thorough', clean.name, first.name],
    ...(requestedModel === 'standard' ? [] : [[requestedModel, clean.name, second.name]]),
    ['generic', clean.name, second.name], ['generic', clean.name, second.name],
  ]);
  expect(logged).toEqual([expect.objectContaining({ code: 'doctoolong', cause: tooBig }), generic, generic]);
  expect(unitRefusals(losses).has('generic')).toBe(false);
  if (requestedModel !== 'standard') expect(unitRefusals(losses).has('standard')).toBe(false);
  expect([...unitRefusals(losses).get(requestedModel)!.values()][0]).toBe(logged[0]);
});

it('continues a row when its unread clean is usable in the next comparison', async () => {
  const [standalone, owner] = items(2);
  const clean = doc(3, 'Agreement.pdf');
  const blackline = doc(4, 'Agreement blackline.pdf');
  const suffixRows: string[] = [];
  await readHandfuls([standalone, owner], [FA, clean, blackline], {
    model: 'standard', explicit: true, room: { items: 2, docs: Infinity, stuck: 0 },
    clean: new Map([[blackline.docId, clean]]),
    planned: new Map([
      [standalone.id, new Set([FA.docId, clean.docId])],
      [owner.id, new Set([FA.docId, clean.docId, blackline.docId])],
    ]),
    sizeOf: (rows) => rows.length,
    isolate: async () => new Map(),
    remember: () => {},
    keepRefusal: () => {},
    check: async (rows, docs) => {
      if (docs.length === 3) throw tooLong('Provider limit');
      if (docs.includes(clean)) suffixRows.push(...rows.map(({ id }) => id));
      return new Map(rows.map(({ id }) => [id, { kind: 'ok', where: [] }]));
    },
  });
  expect(suffixRows).toEqual([standalone.id, owner.id]);
});

it.each([false, true])('sends the recovered clean to every row that chose it (explicit: %s)',
  async (explicit) => {
    const [standalone, owner] = items(2);
    const clean = doc(3, 'Agreement.pdf');
    const blackline = doc(4, 'Agreement blackline.pdf');
    const calls: string[][] = [];
    const losses = new Map();
    const run = () => readHandfuls([standalone, owner], [clean, blackline], {
      dealId: 'd1', model: 'standard', losses, explicit, room: { items: 2, docs: Infinity, stuck: 0 },
      clean: new Map([[blackline.docId, clean]]),
      planned: new Map([[standalone.id, new Set([clean.docId])], [owner.id, new Set([clean.docId, blackline.docId])]]),
      sizeOf: (rows) => rows.length,
      isolate: async () => new Map(),
      remember: () => {},
      keepRefusal: () => {},
      check: async (rows, docs) => {
        calls.push(docs.map(({ name }) => name));
        if (docs.includes(blackline)) throw tooLong('Provider limit');
        expect(rows).toEqual([standalone, owner]);
        return new Map(rows.map(({ id }) => [id, { kind: 'ok', where: [] }]));
      },
    });
    await checklistRun.run({ losses, keep: () => {} }, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const replies = await run();
        expect(replies.get(standalone.id)?.kind).toBe('ok');
        expect(replies.get(owner.id)?.kind).toBe('ok');
      }
    });
    expect(calls).toEqual([[clean.name, blackline.name], [clean.name], [clean.name]]);
  });

it.each([true, false])('keeps settled rows when a suffix is generically refused (required: %s)', async (explicit) => {
  const [finished, continuing] = items(2);
  const generic = classify({ provider: 'claude', status: 403, text: 'Account blocked' });
  const attempts: number[] = [];
  const replies = await readHandfuls([finished, continuing], [FA, TS], {
    model: 'standard', explicit, room: { items: 2, docs: Infinity, stuck: 0 },
    clean: new Map(),
    planned: new Map([
      [finished.id, new Set(explicit ? [FA.docId] : [FA.docId, TS.docId])],
      [continuing.id, new Set([FA.docId, TS.docId])],
    ]),
    sizeOf: (rows) => rows.length,
    isolate: async () => new Map(),
    remember: () => {},
    keepRefusal: () => {},
    check: async (rows, docs) => {
      attempts.push(docs.length);
      if (docs.length > 1) throw tooLong('Provider limit');
      if (docs.includes(TS)) throw generic;
      return new Map(rows.map(({ id }) => [
        id, id === finished.id || explicit ? { kind: 'ok', where: [] } : { kind: 'none', need: 'Suffix' },
      ]));
    },
  });
  expect(attempts).toEqual([2, 1, 1]);
  expect(replies.get(finished.id)?.kind).toBe('ok');
  expect(replies.get(continuing.id)).toMatchObject({ kind: 'weak', last: true });
});

it.each([
  [UNREACHED, `${SERVICE} could not be reached`],
  [CUT_BEFORE_IT, `It was not checked: ${SERVICE}’s replies on the items before it were cut off at the length limit.`],
  [UNUSABLE_ON_IT, `${SERVICE}’s reply on it could not be used.`],
])('names the configured service in “%s”', (message, expected) => {
  expect(message).toBe(expected);
});

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'borrower', 'lender', 'margin'] });
const TS = doc(2, 'Term sheet.pdf', { pages: 12, words: ['term', 'sheet', 'margin', 'facility'] });
const room = () => ({ d1: [FA, TS] });
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, text: `Checklist point ${i + 1} about the credit agreement` }));
type Mode = 'flagged' | 'silent';
/** every reply to a call `which` picks that is longer than `cap` characters comes back cut at `cap` */
function capped(s: ReturnType<typeof setup>, cap: number, mode: Mode, which: (prompt: string) => boolean = () => true) {
  const orig = s.svc.complete.bind(s.svc); const cut = { n: 0 };
  s.svc.complete = async (input) => {
    const r = await orig(input); if (!which(input.prompt) || r.length <= cap) return r;
    cut.n++; if (mode === 'flagged') throw cutOff('cut off', r.slice(0, cap)); return r.slice(0, cap);
  };
  return cut;
}
const LONG = 'The credit agreement sets the margin at 2.25% while the term sheet sets it at 2.00%, and '
  + 'nothing reconciles the two. [^1] [^2]';
/** a call that settles items on documents; the check agent's turns, which find them, are not these */
const isCheck = (p: string) => p.includes('Check each of these checklist items')
  && !p.includes('Find the documents that settle each one yourself');

/** the fast agent flags the items a test plants as findings, for the standard model to settle; it passes the others */
const flagAll = () => 'finding' as const;
const flagging = (planted: RegExp) => (item: { text: string }) => (
  planted.test(item.text) ? 'finding' as const : undefined
);
/** a checklist of n broad items */
const listOf = (n: number) => () => ({ broad: items(n), product: [], sector: [] });
/** the standard reply that passes every item it is asked about */
const okReply = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });

// A generic refusal belongs to the ask, including for rows that never reached the model.
it.each([
  [400, 'Your credit balance is too low.\nAdd credits to continue.'],
  [403, 'Access denied for this request.'],
])('a generic %i stops the first Standard checklist ask without blaming a document', async (status, providerText) => {
  let failures = 0;
  const log = failureLog(new Mem());
  const s = setup((call) => {
    if (isCheck(call.prompt) && call.model === 'standard' && failures === 0) {
      failures++;
      throw classify({ provider: 'claude', status, text: providerText });
    }
    return okReply(call);
  }, room(), { flags: flagAll, checklist: listOf(4), failures: log });
  s.svc.outputLimit = () => 1000; // The Standard reply budget fits only two rows per part.
  await deal(s.repo);
  const result = val(await s.ai.firstPass('d1'));
  const asks = s.calls.filter((call) => isCheck(call.prompt));
  expect(itemsIn(asks[0])).toHaveLength(2);
  expect(failures).toBe(1);
  expect.soft(asks.map(({ model }) => model)).toEqual(['standard']);
  expect.soft(result.unsettled).toEqual(items(4).map(({ id }) => id));
  const cause = `${control.models.service} (standard): ${providerText}`;
  expect(log.read().map(({ what, cause }) => ({ what, cause }))).toEqual([{ what: 'check ask refused', cause }]);
  const rows = val(await s.ai.checklist!('d1'));
  expect(rows).toHaveLength(4);
  for (const row of rows) {
    expect.soft(row).toMatchObject({ result: 'unsettled', why: cause });
  }
});

// A cutoff or unusable reply still leaves the existing recovery path available.
it.each(['cutoff', 'unusable'])('recovers from a first Standard %s reply', async (mode) => {
  let attempts = 0;
  const s = setup((call) => {
    if (isCheck(call.prompt) && ++attempts === 1) {
      if (mode === 'cutoff') throw cutOff('cut off', '{"items":[');
      return { items: [{ id: 'not-an-item', result: 'ok' }] };
    }
    return okReply(call);
  }, room(), { flags: flagAll, checklist: listOf(4) });
  s.svc.outputLimit = () => 1000;
  await deal(s.repo);
  expect(val(await s.ai.firstPass('d1')).unsettled).toEqual([]);
  expect(attempts).toBeGreaterThan(2);
});

it('keeps a Standard outage on the unreachable path', async () => {
  const s = setup((call) => {
    if (isCheck(call.prompt)) throw classify({ provider: 'claude', status: 503, text: 'Provider unavailable' });
    return okReply(call);
  }, room(), { flags: flagAll, checklist: listOf(4) });
  await deal(s.repo);
  expect(await s.ai.firstPass('d1')).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
});

// An upload with the same status and text as an ask refusal must not stop the checklist.
it('excludes a classified upload refusal even without a code', () => {
  const refusal = classify({ provider: 'claude', status: 400, text: 'Access denied', upload: true });
  expect(refusal).toMatchObject({ retryable: false });
  expect(isGenericRefusal(refusal)).toBe(false);
});

/** The chat model requests an indexed search before the fixture reads or cites a margin document. */
function searchForMargin(reply: (call: Call) => unknown) {
  return (call: Call) => {
    if (call.system?.includes('You work in turns') && !call.prompt.includes('You searched documents for “margin”')) {
      return { tool: 'search', what: 'documents', query: 'margin' };
    }
    return reply(call);
  };
}

describe.each(['flagged', 'silent'] as Mode[])('a reply cut off at the length limit (%s)', (mode) => {
  it('the check keeps what came back whole and asks about the rest in smaller parts: all 240 items settle, findings whole', async () => {
    const shared = new Mem();
    const s = setup(
      (c: Call) => ({
        items: itemsIn(c).map((it) =>
          /point \d*[78] /.test(it.text)
            ? {
                id: it.tag,
                result: 'finding',
                title: `Margin differs (${it.text})`,
                workstream: 'Legal',
                body: [LONG],
                next: 'Ask which applies.',
                sources: [
                  { doc: nth(c, 1), page: 3 },
                  { doc: nth(c, 1), page: 7 },
                ],
              }
            : { id: it.tag, ...OK(c) },
        ),
      }),
      room(),
      { shared, installId: 'pc', flags: flagging(/point \d*[78] /), checklist: listOf(240) },
    );
    await deal(s.repo);
    // a call holding several of the findings does not fit
    const cut = capped(s, 700, mode, isCheck);
    const r = val(await s.ai.firstPass('d1')); const p = val(await s.ai.progress('d1'));
    expect(cut.n).toBeGreaterThan(0); expect(r.unsettled).toEqual([]);
    expect(p.checklist).toEqual({ items: 240, satisfied: 192, findings: 48, gaps: 0, unsettled: 0 });
    const rows = val(await s.repo.list('finding', 'd1'));
    expect(rows).toHaveLength(48);
    for (const { envelope } of rows) {
      expect(envelope.data).toMatchObject({ body: [citedFromModel(LONG, 2)] });
    }
    expect(s.calls.filter((c) => isCheck(c.prompt)).length).toBeLessThan(240);   // parts shrink once and stay small: under one call per item
  });

  it('an item whose reply is cut off even alone is left unsettled, saying so, and nothing is guessed for it', async () => {
    const shared = new Mem();
    const s = setup(
      (c: Call) => ({
        items: itemsIn(c).map((it) =>
          /point 3 /.test(it.text)
            ? {
                id: it.tag,
                result: 'finding',
                title: 'Margin differs',
                workstream: 'Legal',
                body: [LONG.repeat(30)],
                next: 'Ask.',
                sources: [
                  { doc: nth(c, 1), page: 3 },
                  { doc: nth(c, 1), page: 7 },
                ],
              }
            : { id: it.tag, ...OK(c) },
        ),
      }),
      room(),
      { shared, installId: 'pc', flags: flagging(/point 3 /), checklist: listOf(25) },
    );
    await deal(s.repo); capped(s, 1500, mode, isCheck);
    const r = val(await s.ai.firstPass('d1')); const rows = val(await s.ai.checklist!('d1'));
    expect(r.unsettled).toEqual(['c3']);
    const cut = `${SERVICE}’s reply on it was cut off at the length limit.`;
    expect(rows.find((x) => x.id === 'c3')).toMatchObject({ result: 'unsettled', why: cut });
    expect(rows.filter((x) => x.result === 'satisfied').length).toBe(24); expect(val(await s.repo.list('finding', 'd1'))).toEqual([]);
  });

  it('a whole item before the cut that cites a document it was not given is asked again, not kept without it (#1162)',
    async () => {
      const unsent = `doc_${'f'.repeat(24)}`;
      const long = (c: Call, tag: string) => ({
        id: tag, result: 'finding', title: 'Margin differs', workstream: 'Legal', body: [LONG.repeat(30)], next: 'Ask.',
        sources: [{ doc: nth(c, 1), page: 3 }],
      });
      const reply = (c: Call) => ({
        items: itemsIn(c).map((it) => (/point 1 /.test(it.text)
          ? { id: it.tag, result: 'ok', where: [{ doc: unsent, page: 1, quote: 'As the item requires.' }] }
          : /point 3 /.test(it.text) ? long(c, it.tag) : { id: it.tag, ...OK(c) })),
      });
      const s = setup(reply, room(), { flags: flagging(/point 3 /), checklist: listOf(5) });
      await deal(s.repo);
      capped(s, 1500, mode, isCheck);
      const r = val(await s.ai.firstPass('d1'));
      // never settled on a citation dropped from it: no reply was kept without it, to be asked again for a place
      expect(s.calls.some((c) => c.prompt.includes('As "ok" it needs "where"'))).toBe(false);
      expect(r.unsettled).toContain('c1');
    });

  it('one item cut off even alone does not leave the rest of the check asked one item per call', async () => {
    const shared = new Mem();
    const s = setup(
      (c: Call) => ({
        items: itemsIn(c).map((it) =>
          /point 3 /.test(it.text)
            ? {
                id: it.tag,
                result: 'finding',
                title: 'Margin differs',
                workstream: 'Legal',
                body: [LONG.repeat(300)],
                next: 'Ask.',
                sources: [
                  { doc: nth(c, 1), page: 3 },
                  { doc: nth(c, 1), page: 7 },
                ],
              }
            : { id: it.tag, ...OK(c) },
        ),
      }),
      room(),
      { shared, installId: 'pc', flags: flagging(/point 3 /), checklist: listOf(400) },
    );
    await deal(s.repo); capped(s, 20000, mode, isCheck);                // four items' replies fit; item 3's alone does not
    const r = val(await s.ai.firstPass('d1'));
    expect(r.unsettled).toEqual(['c3']);
    const checks = s.calls.filter((c) => isCheck(c.prompt));
    // the flagged item and the sample of passes: far fewer than one call per item
    expect(checks.length).toBeLessThan(110);
    expect(itemsIn(checks[checks.length - 1]).length).toBeGreaterThan(1);
  });

  it('three long items in a row stop asking only for the moment: the items after them are asked again, never marked cut off', async () => {
    const shared = new Mem();
    const s = setup(
      (c: Call) => ({
        items: itemsIn(c).map((it) =>
          /point [345] /.test(it.text)
            ? {
                id: it.tag,
                result: 'finding',
                title: 'Margin differs',
                workstream: 'Legal',
                body: [LONG.repeat(300)],
                next: 'Ask.',
                sources: [
                  { doc: nth(c, 1), page: 3 },
                  { doc: nth(c, 1), page: 7 },
                ],
              }
            : { id: it.tag, ...OK(c) },
        ),
      }),
      room(),
      { shared, installId: 'pc', flags: flagging(/point [345] /), checklist: listOf(200) },
    );
    await deal(s.repo); capped(s, 20000, mode, isCheck);
    const r = val(await s.ai.firstPass('d1'));
    expect(r.unsettled).toEqual(['c3', 'c4', 'c5']);
    expect(val(await s.ai.progress('d1')).checklist).toMatchObject({ items: 200, satisfied: 197, unsettled: 3 });
  });

  it('when nothing fits in a reply, each look at a handful costs one probe: 2,000 items take fewer calls than items, none called a gap', async () => {
    const shared = new Mem();
    const s = setup(okReply, room(), { shared, installId: 'pc', flags: flagAll, checklist: listOf(2000) });
    await deal(s.repo); capped(s, 50, mode, isCheck);
    val(await s.ai.firstPass('d1')); const p = val(await s.ai.progress('d1'));
    expect(p.checklist).toMatchObject({ items: 2000, gaps: 0, unsettled: 2000 });
    const n = s.calls.filter((c) => isCheck(c.prompt)).length;
    // under one call per item
    expect(n).toBeLessThan(2000);
  });

  it('a model whose replies were all cut for a while is asked again once the service recovers', async () => {
    const shared = new Mem();
    const s = setup(okReply, room(), { shared, installId: 'pc', flags: flagAll, checklist: listOf(2000) });
    await deal(s.repo);
    const orig = s.svc.complete.bind(s.svc); let n = 0;
    s.svc.complete = async (input) => { const r = await orig(input); if (!isCheck(input.prompt)) return r; n++; if (n < 30 || n > 60) return r; if (mode === 'flagged') throw cutOff('cut off', r.slice(0, 50)); return r.slice(0, 50); };
    val(await s.ai.firstPass('d1')); const p = val(await s.ai.progress('d1'));
    expect(n).toBeGreaterThan(60); expect(p.checklist.gaps).toBe(0); expect(p.checklist.satisfied).toBeGreaterThanOrEqual(1850);   // 1,958: the rest were asked while every reply was cut, and say so
  });

  it.each([['18|19|20|22'], ['18|19|20|21|22|23'], ['18|19|20|21|22|24|25']])('long items %s: a long item early in the handful after a pause does not send the handful to the thorough model', async (which) => {
    const shared = new Mem(); const long = new RegExp(`point (${which}) `);
    // the thorough model's replies cannot be read: an ordinary item sent to it would end not settled
    const s = setup(
      (c: Call) =>
        c.model === 'thorough'
          ? 'not JSON'
          : {
              items: itemsIn(c).map((it) =>
                long.test(it.text)
                  ? {
                      id: it.tag,
                      result: 'finding',
                      title: 'Margin differs',
                      workstream: 'Legal',
                      body: [LONG.repeat(300)],
                      next: 'Ask.',
                      sources: [
                        { doc: nth(c, 1), page: 3 },
                        { doc: nth(c, 1), page: 7 },
                      ],
                    }
                  : { id: it.tag, ...OK(c) },
              ),
            },
      room(),
      { shared, installId: 'pc', flags: flagging(long), checklist: listOf(400) },
    );
    await deal(s.repo); capped(s, 20000, mode, isCheck);
    const r = val(await s.ai.firstPass('d1'));
    expect([...r.unsettled].sort()).toEqual(which.split('|').map((n) => `c${n}`).sort());
  });

  it.each([6, 8])('%i long items in a row leave only themselves not settled, not the ordinary items after them', async (run) => {
    const shared = new Mem(); const long = new Set(Array.from({ length: run }, (_, k) => `c${101 + k}`));
    const longRun = new RegExp(`point (${[...long].map((id) => id.slice(1)).join('|')}) `);
    const s = setup(
      (c: Call) => ({
        items: itemsIn(c).map((it) =>
          long.has(/point (\d+) /.exec(it.text) ? `c${/point (\d+) /.exec(it.text)![1]}` : '')
            ? {
                id: it.tag,
                result: 'finding',
                title: 'Margin differs',
                workstream: 'Legal',
                body: [LONG.repeat(300)],
                next: 'Ask.',
                sources: [
                  { doc: nth(c, 1), page: 3 },
                  { doc: nth(c, 1), page: 7 },
                ],
              }
            : { id: it.tag, ...OK(c) },
        ),
      }),
      room(),
      { shared, installId: 'pc', flags: flagging(longRun), checklist: listOf(400) },
    );
    await deal(s.repo); capped(s, 20000, mode, isCheck);
    const r = val(await s.ai.firstPass('d1'));
    expect([...r.unsettled].sort()).toEqual([...long].sort());
  });

  it('rewording 2,400 items on import finds every suggestion, asking again only after the last whole one', async () => {
    const s = setup((c: Call) => { if (!c.prompt.includes('Propose new wording')) return {}; const lines = c.prompt.split('\n').filter((l) => /^\d+: /.test(l)).map((l) => +/Item (\d+)/.exec(l)![1]);   // every fourth item of the list is unclear, wherever it falls in a part
      return { items: lines.flatMap((g, k) => (g % 4 === 1 ? [{ n: k + 1, text: `Reworded point ${g}, which must be signed and in force`, why: 'unclear' }] : [])) }; }, {}, { shared: new Mem(), installId: 'pc' });
    const cut = capped(s, 2000, mode, (p) => p.includes('Propose new wording'));
    const out = val(await s.ai.reword!({ items: Array.from({ length: 2400 }, (_, i) => `Item ${i + 1} is in place`) }));
    expect(cut.n).toBeGreaterThan(0); expect(out.length).toBe(600); expect(out.every((x) => /in force$/.test(x.text))).toBe(true);
    expect(out.map((x) => x.at)).toEqual(Array.from({ length: 600 }, (_, k) => k * 4));
  });

  it('matching 2,400 items to workstreams finds every answer, asking again only after the last whole one', async () => {
    const asks = (c: Call) => c.prompt.includes('Which workstream');
    const answer = (c: Call) => [...c.prompt.matchAll(/^\[W(\d+)\] /gm)]
      .map((m) => ({ n: `W${m[1]}`, workstream: 'Legal' }));
    const s = setup((c: Call) => (!asks(c) ? {} : { items: answer(c) }),
      {}, { shared: new Mem(), installId: 'pc' });
    const cut = capped(s, 400, mode, (p) => p.includes('Which workstream'));
    const items = Array.from({ length: 2400 }, (_, i) => ({ text: `Item ${i + 1} is in place` }));
    const out = val(await s.ai.matchWorkstreams!({ items, workstreams: ['Legal', 'Other'] }));
    expect(cut.n).toBeGreaterThan(0);
    expect(out.matches.map((x) => x.at)).toEqual(Array.from({ length: 2400 }, (_, k) => k));
  });

  it('the duplicate check keeps the pairs that came whole and halves the rest: every pair is found, none listed as missed', async () => {
    const s = setup((c: Call) => { if (!c.prompt.includes('ask for exactly the same thing')) return {}; const m = Number(/Items 1 to (\d+)/.exec(c.prompt)![1]); const shown = c.prompt.split('\n').filter((l) => /^\d+: /.test(l)).map((l) => +/Item (\d+)/.exec(l)![1]); const at = new Map(shown.map((g, k) => [g, k + 1]));
      return { pairs: shown.slice(0, m).filter((g) => g <= 40).map((g) => ({ a: at.get(g)!, b: at.get(g + 100)!, why: 'both ask for the same signed agreement' })).filter((p) => p.b) }; }, {}, { shared: new Mem(), installId: 'pc' });
    const cut = capped(s, 2000, mode, (p) => p.includes('ask for exactly the same thing'));   // about 30 pairs fit
    const r = val(await s.ai.sameMeaning!({ items: Array.from({ length: 200 }, (_, i) => `Item ${i + 1} is in place`), against: [] }));
    expect(cut.n).toBeGreaterThan(0); expect(r.pairs.length).toBe(40); expect(r.missed).toBeUndefined();
  });

  it('a chat answer cut off is asked for once more, shorter; cut off again, it fails saying the reply was too long, and no cut text is shown', async () => {
    const short = 'The credit agreement sets 2.25%; the term sheet 2.00%. [^1] [^2]';
    const s = setup(
      searchForMargin((c) => ({
        text: c.prompt.includes('about half as long') ? short : `${LONG} ${LONG} ${LONG}`,
        sources: [
          { doc: nth(c, 1), page: 3 },
          { doc: nth(c, 2), page: 1 },
        ],
      })),
      room(),
    );
    await deal(s.repo); capped(s, 300, mode, (p) => !p.includes('It cannot be read as written'));
    const a = val(await s.ai.answer({ dealId: 'd1', message: 'What margin applies under the credit agreement?', history: [], model: 'standard' }));
    expect((a as { text: string }).text).toContain('2.25%; the term sheet 2.00%');
    const t = setup(
      searchForMargin((c) => ({ text: `${LONG} ${LONG} ${LONG}`, sources: [{ doc: nth(c, 1), page: 3 }] })),
      room(),
    );
    await deal(t.repo); capped(t, 300, mode);
    const b = await t.ai.answer({ dealId: 'd1', message: 'What margin applies under the credit agreement?', history: [], model: 'standard' });
    expect(!b.ok && b.error).toMatchObject({ kind: 'failed', message: TOO_LONG_REPLY, cause: expect.any(String) });
  });

  it('a draft cut off is asked for once more, shorter, and never comes back as "the documents do not answer it"', async () => {
    const isDraft = (p: string) => p.includes('Draft a response to this question');
    const s = setup(
      (c: Call) =>
        isDraft(c.prompt)
          ? {
              status: 'found',
              text: c.prompt.includes('about half as long') ? 'The margin is 2.25%. [^1]' : `${LONG} ${LONG}`,
              sources: [{ doc: nth(c, 1), page: 3 }],
              reused: [],
            }
          : {},
      room(),
    );
    await deal(s.repo); capped(s, 200, mode, isDraft);
    const r = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_new', questionText: 'Which margin applies under the credit agreement and the term sheet?' }));
    expect(r).toMatchObject({ status: 'found', text: 'The margin is 2.25%. [^1]' });
  });
});

describe('limits the service sets', () => {
  it('the check sizes its parts to the output limit the service reports', async () => {
    const shared = new Mem();
    const s = setup(okReply, room(), { shared, installId: 'pc', checklist: listOf(40) });
    await deal(s.repo); s.svc.outputLimit = () => 1000;                  // 60% of 1,000 tokens at 250 a settled item: 2 a call
    val(await s.ai.firstPass('d1'));
    const sizes = s.calls.filter((c) => isCheck(c.prompt)).map((c) => itemsIn(c).length);
    expect(sizes.length).toBeGreaterThan(0); expect(Math.max(...sizes)).toBeLessThanOrEqual(2);
  });

  it('rewording sizes its parts to the input limit the service reports as well', async () => {
    const s = setup((c: Call) => (c.prompt.includes('Propose new wording') ? { items: [] } : {}), {}, { shared: new Mem(), installId: 'pc' });
    s.svc.inputLimit = () => 4000;                                         // 60% of 4,000 tokens at about 12 an item: 200 would fit, so the cap of 120 holds
    val(await s.ai.reword!({ items: Array.from({ length: 240 }, (_, i) => `Item ${i + 1} is in place`) }));
    expect(s.calls.length).toBe(2);
    const t = setup((c: Call) => (c.prompt.includes('Propose new wording') ? { items: [] } : {}), {}, { shared: new Mem(), installId: 'pc' });
    t.svc.inputLimit = () => 4000;                                         // long items, about 104 tokens each: 23 a call
    val(await t.ai.reword!({ items: Array.from({ length: 240 }, (_, i) => `Item ${i + 1}: ${'the executed agreement is in place and in force '.repeat(6)}`) }));
    expect(t.calls.map((c) => c.prompt.split('\n').filter((l) => /^\d+: /.test(l)).length).slice(0, 2)).toEqual([23, 23]);
  });

  it('a request refused as too long is asked again with the likeliest half of the documents', async () => {
    const s = setup(
      searchForMargin((c) => ({ text: 'The margin is 2.25%. [^1]', sources: [{ doc: nth(c, 1), page: 3 }] })),
      room(),
    );
    await deal(s.repo); const orig = s.svc.complete.bind(s.svc);
    s.svc.complete = async (input) => { if ((input.files?.length ?? 0) > 1) throw tooLong('too long', 400); return orig(input); };
    const a = val(await s.ai.answer({ dealId: 'd1', message: 'What margin applies under the credit agreement and the term sheet?', history: [], model: 'standard' }));
    expect((a as { text: string }).text).toContain('2.25%');
    const asked = s.calls.filter((c) => c.prompt.startsWith('Documents:')).map((c) => c.files.length); expect(asked.at(-1)).toBe(1);
  });

  it('a memo rates 150 open findings whatever the output limit, keeping each rating that came back whole', async () => {
    const s = setup(() => ({}), {}, {}); await deal(s.repo);
    for (let k = 0; k < 150; k++) await finding(s.repo, `f_${k}`, `Point ${k} differs`);
    const rated = (c: Call) => ({ ratings: recordMatches(c.prompt).map((m) => ({ id: m[1], rating: 'Medium' })) });
    s.svc.script = (c) => JSON.stringify(
      c.prompt.startsWith('Rate each of these open findings') ? rated(c) : { paragraphs: ['A project.'] },
    );
    const cut = capped(s, 400, 'flagged', (p) => p.startsWith('Rate each'));
    const m = val(await s.ai.memo!('d1'));
    expect(cut.n).toBeGreaterThan(0); expect(Object.keys(m.ratings).length).toBe(150);
  });
});

describe('faults found in the first build', () => {
  it('a whole reply with a stray quote (36" for inches) is read as whole, not as cut off', async () => {
    const isDraft = (p: string) => p.includes('Draft a response to this question');
    const passage = 'The pipeline is 36" in diameter.';
    const s = setup(
      (c: Call) =>
        isDraft(c.prompt)
          ? `{"status": "found", "text": "${passage} [^1]", `
            + `"sources": ${JSON.stringify([quotedPage(nth(c, 1), 3, passage)])}, "reused": []}`
          : {},
      room(),
    );
    await deal(s.repo);
    const r = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_new', questionText: 'What is the diameter of the pipeline under the credit agreement?' }));
    expect(r).toMatchObject({ status: 'found' }); expect(s.calls.filter((c) => isDraft(c.prompt)).length).toBe(1);
  });

  it('a check whose requests are refused as too long sends fewer documents first, carries that on, and stays within a few calls a group', async () => {
    const shared = new Mem(); const many = Array.from({ length: 8 }, (_, k) => doc(10 + k, `Credit agreement part ${k + 1}.pdf`, { words: ['facility', 'agreement', 'margin'] }));
    const s = setup(okReply, { d1: many }, { shared, installId: 'pc', flags: flagAll, checklist: listOf(60) });
    await deal(s.repo); const orig = s.svc.complete.bind(s.svc); let refused = 0;
    s.svc.complete = async (input) => { if (isCheck(input.prompt) && (input.files?.length ?? 0) > 2) { refused++; throw tooLong('too long', 400); } return orig(input); };
    const r = val(await s.ai.firstPass('d1'));
    expect(r.unsettled).toEqual([]); expect(refused).toBeLessThanOrEqual(3);                     // 8 → 4 → 2 documents, once for the whole run
    // one document too long even alone: each group is given up after a call or two, never asked item by item
    const t = setup(okReply, { d1: many }, {
      shared: new Mem(),
      installId: 'pc',
      flags: flagAll,
      checklist: listOf(60),
    });
    await deal(t.repo); const tOrig = t.svc.complete.bind(t.svc); let tRefused = 0;
    t.svc.complete = async (input) => { if (isCheck(input.prompt)) { tRefused++; throw tooLong('too long', 400); } return tOrig(input); };
    const u = val(await t.ai.firstPass('d1'));
    expect(u.unsettled.length).toBe(60); expect(tRefused).toBeLessThanOrEqual(8 * 4);       // each document is refused alone once per model at most, then left out
    expect(val(await t.ai.checklist!('d1'))[0]).toMatchObject({
      result: 'unsettled',
      why: expect.stringContaining("claude (standard): Credit agreement part 1.pdf: too long to send: too long"),
    });
  });

  it('one document too long on its own is left out, and the rest of the run goes on at full size with the others', async () => {
    const big = doc(9, 'Credit agreement turbine annex.pdf', { words: ['facility', 'agreement', 'margin', 'turbine'] });
    const others = Array.from({ length: 7 }, (_, k) => doc(10 + k, `Credit agreement part ${k + 1}.pdf`, { words: ['facility', 'agreement', 'margin'] }));
    const s = setup(okReply, { d1: [big, ...others] }, {
      shared: new Mem(),
      installId: 'pc',
      flags: flagAll,
      checklist: listOf(200),
    });
    await deal(s.repo); const orig = s.svc.complete.bind(s.svc); let refused = 0;
    s.svc.complete = async (input) => { if (isCheck(input.prompt) && (input.files ?? []).some((id) => /turbine/.test(s.svc.files.get(id)?.name ?? ''))) { refused++; throw tooLong('too long', 400); } return orig(input); };
    const r = val(await s.ai.firstPass('d1')); const answered = s.calls.filter((c) => isCheck(c.prompt));
    expect(r.unsettled).toEqual([]); expect(refused).toBeLessThanOrEqual(4);                     // 8 → 4 → 2 → 1 documents: the long one, found once
    // the standard model settles the flagged items itemsPerCall at a time, the most it is given in one call
    const full = control.limits.itemsPerCall;
    expect(answered.length).toBeLessThanOrEqual(200 / full * 3);
    expect(Math.max(...answered.map((c) => itemsIn(c).length))).toBe(full);
    for (const row of val(await s.ai.checklist!('d1'))) {
      expect(row.why).toBe(`claude (standard): ${big.name}: too long to send: too long`);
    }
  });

  it('a reply cut after a closing bracket inside its text is still cut off, and a chat repair that is cut is never shown', async () => {
    const cutText = '{"text": "Under clause 4.2] of the draft the borrower must raise it where the borrower';
    const s = setup(() => cutText, room(), { fix: () => cutText });
    await deal(s.repo);
    const a = await s.ai.answer({ dealId: 'd1', message: 'What margin applies under the credit agreement?', history: [], model: 'standard' });
    expect(!a.ok && a.error.message).toBe(TOO_LONG_REPLY);
  });

  it('an answer whose likeliest document is too long on its own is given from the others', async () => {
    const s = setup(
      searchForMargin((c) => ({ text: 'The margin is as stated. [^1]', sources: [{ doc: nth(c, 2), page: 1 }] })),
      { d1: [FA, TS, doc(3, 'Facility side letter.pdf', { words: ['facility', 'agreement', 'margin', 'lender'] })] },
    );
    await deal(s.repo); const orig = s.svc.complete.bind(s.svc); let first = ''; let refused = 0;      // whichever document is ranked first is the long one
    s.svc.complete = async (input) => { if (input.prompt.startsWith('Documents:')) { first ||= input.files![0]; if (input.files!.includes(first)) { refused++; throw tooLong('too long', 400); } } return orig(input); };
    const a = val(await s.ai.answer({ dealId: 'd1', message: 'What margin applies under the credit agreement and the term sheet?', history: [], model: 'standard' })) as { text: string; sources: { doc: string }[] };
    expect(refused).toBe(3);                                                                       // three documents, two, then the long one alone
    expect(a.text).toContain('as stated'); expect(a.sources.length).toBe(1);
    expect(s.calls.filter((c) => c.prompt.startsWith('Documents:')).at(-1)!.files.length).toBe(2);   // the two that fit, sent together once the long one was found
  });

  it('a kept chat conversation refused as too long carries on in a new one, compacted, and answers', async () => {
    const s = setup(
      () => ({ text: 'The margin is 2.25%.', sources: [] }),
      room(),
    );
    await deal(s.repo);
    const first = val(await s.ai.answer({ dealId: 'd1', message: 'What margin applies under the credit agreement?', history: [], model: 'standard' })) as { thread?: import('../../src/ports').ModelThread };
    expect(first.thread?.id).toBeTruthy();
    const orig = s.svc.converse.bind(s.svc); let refused = 0;
    s.svc.converse = async (input) => { if (input.conversation) { refused++; throw tooLong('too long', 400); } return orig(input); };
    const second = await s.ai.answer({ dealId: 'd1', message: 'And under the term sheet?', history: [{ role: 'me',
      text: 'What margin applies under the credit agreement?' }, { role: 'ai', text: 'The margin is 2.25%. [^1]' }],
      model: 'standard', thread: first.thread });
    expect(second.ok).toBe(true); expect(refused).toBe(1);
  });
});

describe('faults found later', () => {
  const names = (s: ReturnType<typeof setup>, files?: string[]) => (files ?? []).map((id) => s.svc.files.get(id)?.name ?? '');

  it('a document too long for the fast model alone is still read by the standard model', async () => {
    const big = doc(9, 'Credit agreement annex.pdf', { words: ['facility', 'agreement', 'margin'] });
    const s = setup((c: Call) => ({ items: itemsIn(c).map((it) => (c.files.some((f) => /annex/.test(f.name)) ? { id: it.tag, ...OK(c) } : { id: it.tag, result: 'more', need: 'the annex' })) }), { d1: [big, TS] }, { shared: new Mem(), installId: 'pc', checklist: () => ({ broad: items(6), product: [], sector: [] }) });
    await deal(s.repo); val(await s.ai.firstPass('d1')); const orig = s.svc.complete.bind(s.svc);
    s.svc.complete = async (input) => { if (isCheck(input.prompt) && input.model === 'fast' && names(s, input.files).some((x) => /annex/.test(x))) throw tooLong('too long', 400); return orig(input); };
    val(await s.ai.checkAll({ dealId: 'd1' }));
    expect(val(await s.ai.checklist!('d1')).map((x) => x.result)).toEqual(Array(6).fill('satisfied'));
  });
});
