// @vitest-environment node
import { docsHash } from '../../src/backend/rounds';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  affectsShown, checkLines, deal, doc, finding, isAffectsAsk, itemsIn, listedIds, Mem, OK, sentNames, setup, val,
  type Call,
} from './reviewKit';

const base = doc(1, 'Credit Agreement.pdf');
const assets = ['North Ridge Wind', 'Pine Creek Solar', 'Cedar Lake Storage', 'Copper Valley Wind'];
const records = [
  ['Grid connection amendment', 'The grid operator revised the connection milestones.'],
  ['Offtake termination notice', 'The buyer gave notice that the power purchase agreement will end.'],
  ['Construction progress report', 'The contractor reported delays to commissioning and energization.'],
  ['Insurance renewal certificate', 'The policy schedule confirms the renewed coverage and deductible.'],
];
const clauses = [
  'The borrower has delivered evidence of the required debt service reserve.',
  'The grid connection agreement sets a firm deadline for commercial operation.',
  'The construction contract includes liquidated damages for missed milestones.',
  'The offtake agreement permits assignment to the security trustee.',
];
const risks = [
  'The grid operator can move the scheduled energization date.',
  'The power buyer can terminate before commercial operation.',
  'The construction guarantee expires before final acceptance.',
  'The insurance deductible exceeds the permitted amount.',
];
const assetAt = (index: number) => assets[index % assets.length];
const arrivals = Array.from({ length: 1_000 }, (_, index) => {
  const [title, summary] = records[Math.floor(index / assets.length) % records.length];
  const date = new Date(Date.UTC(2026, 0, 1 + Math.floor(index / (assets.length * records.length))));
  return doc(1000 + index, `${assetAt(index)} - ${title} - ${date.toISOString().slice(0, 10)}.pdf`, { summary });
});
const items = Array.from({ length: 2_000 }, (_, index) => ({
  id: `i_${String(index).padStart(24, '0')}`,
  text: `${assetAt(index)} expansion, parcel ${Math.floor(index / (assets.length * clauses.length)) + 1}: `
    + clauses[Math.floor(index / assets.length) % clauses.length],
}));
const findings = Array.from({ length: 105 }, (_, index) => `f_${String(index).padStart(24, '0')}`);

function firstPair(call: Call) {
  const targets = affectsShown({ prompt: call.shared ?? call.prompt });
  const [arrival] = affectsShown(call).docs;
  return `${[...targets.findings, ...targets.items][0]} ${arrival}`;
}

async function run(caches: boolean, count: number, affects = (call: Call, _attempt: number): unknown =>
  ({ affected: [firstPair(call)] })) {
  const result = setup((call) => ({ items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })) }),
    { d1: [base] }, {
      shared: new Mem(), installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }),
      affects, verify: () => ({ stands: false }),
    });
  result.svc.cachesPrefix = caches;
  result.svc.inputLimit = () => 200_000;
  result.svc.outputLimit = () => 48_000;
  await deal(result.repo);
  val(await result.ai.firstPass('d1'));
  for (const [index, id] of findings.entries()) {
    await finding(result.repo, id, `${assetAt(index)}: ${risks[Math.floor(index / assets.length) % risks.length]}`);
  }
  result.recs.d1.push(...arrivals.slice(0, count));
  const pass = val(await result.ai.firstPass('d1'));
  const calls = result.svc.calls.filter(isAffectsAsk);
  return { calls, pass, sent: result.ai.usage().find((line) => line.kind === 'affects')?.sent };
}

let cached: Awaited<ReturnType<typeof run>>;
beforeAll(async () => { cached = await run(true, 1_000); }, 60_000);

it('puts 1,000 documents in 20 affects calls', () => {
  expect(cached.calls).toHaveLength(20);
});

it('repeats the same two shared prefixes across the ten questions', () => {
  const prefixes = [...new Set(cached.calls.map((call) => call.shared))];
  expect(prefixes).toHaveLength(2);
  for (const prefix of prefixes) {
    expect(prefix).toBeTruthy();
    expect(cached.calls.filter((call) => call.shared === prefix)).toHaveLength(10);
  }
  const shown = prefixes.map((prefix) => affectsShown({ prompt: prefix ?? '' }));
  expect(shown.flatMap((part) => part.findings).sort()).toEqual([...findings].sort());
  expect(shown.flatMap((part) => part.items).sort()).toEqual(items.map((item) => item.id).sort());
});

it('keeps the target lists separate from the 100 arrivals and counts both in usage', async () => {
  for (const call of cached.calls) {
    const shown = affectsShown(call);
    expect(shown.docs).toHaveLength(100);
    expect(shown.findings).toEqual([]);
    expect(shown.items).toEqual([]);
    expect(call.shared).not.toMatch(/^doc_/m);
  }
  const joined = await run(false, 1_000);
  expect(joined.calls.map((call) => call.prompt)).toEqual(
    cached.calls.map((call) => `${call.shared}\n\n${call.prompt}`),
  );
  const sent = cached.calls.reduce((sum, call) => sum + call.shared!.length + call.prompt.length, 0);
  expect(cached.sent).toBe(sent);
  expect(joined.sent).toBe(sent + 2 * cached.calls.length);   // the joined text adds a blank line
  expect(cached.pass).toEqual(joined.pass);
  expect(cached.pass.marked).toEqual([findings[0]]);
}, 60_000);

it('keeps the shared prefix intact when retrying an unknown id', async () => {
  const { calls, pass } = await run(true, 1, (call, attempt) =>
    ({ affected: [attempt === 1 ? `unknown ${arrivals[0].docId}` : firstPair(call)] }));
  expect(calls[0].shared).toContain(findings[0]);
  expect(calls[1].shared).toBe(calls[0].shared);
  expect(calls[1].prompt).toContain('unknown');
  expect(pass.marked).toEqual([findings[0]]);
}, 60_000);

it('keeps whole pairs from a cut-off reply and asks for the rest', async () => {
  const entry = (id: string) => JSON.stringify(`${id} ${arrivals[0].docId}`);
  const { calls, pass } = await run(true, 1, (call, attempt) => attempt === 1
    ? `{"affected": [${entry(findings[0])}, ${entry(findings[1])}, "f_`
    : { affected: call.shared?.includes(findings[2]) ? [`${findings[2]} ${arrivals[0].docId}`] : [] });
  expect(calls[0].shared).toContain(findings[0]);
  expect(calls.slice(1).some((call) => call.shared?.includes(findings[2]))).toBe(true);
  expect(pass.marked.sort()).toEqual(findings.slice(0, 3));
}, 60_000);

const baseline = [base, ...Array.from({ length: 8 }, (_, index) => doc(2 + index, `Reserve Schedule ${index}.pdf`))];
const namedForFinding = arrivals.slice(97, 127);
const namedForItem = arrivals.slice(197, 209);
const gapArrival = arrivals[300];
const missingArrival = arrivals[400];
const keywords = Array.from({ length: 30 }, (_, index) => `keyword-${index}`);
const keywordArrival = { ...arrivals[999], summary: undefined, words: keywords };
const targetArrivals = new Map([
  [findings[0], namedForFinding],
  [items[0].id, namedForItem],
  [items[1].id, [gapArrival]],
  [items[2].id, [missingArrival]],
]);

function nameArrivals(call: Call) {
  const { findings, items } = affectsShown({ prompt: call.shared ?? call.prompt });
  const shown = new Set(affectsShown(call).docs);
  const pairs = [...findings, ...items].flatMap((id) => (targetArrivals.get(id) ?? [])
    .filter((record) => shown.has(record.docId)).map((record) => `${id} ${record.docId}`));
  return { affected: pairs.length ? [...pairs, pairs[0]] : [] };
}

const allNames = (calls: Call[]) => [...new Set(calls.flatMap(sentNames))].sort();
const namesOf = (records: typeof arrivals) => records.map((record) => record.name).sort();

function evidenceCheck(call: Call) {
  const contradiction = namedForItem.at(-1)!;
  const changed = sentNames(call).includes(contradiction.name);
  return { items: itemsIn(call).map(({ tag }) => {
    const result = tag === items[0].id && changed ? {
      result: 'finding', title: 'Reserve requirement breached', body: ['The reserve falls short. [1]'],
      sources: [{ doc: contradiction.docId, page: 1 }],
    } : OK(call);
    return { id: tag, ...result };
  }) };
}

async function evidence() {
  const shared = new Mem();
  const recs = { d1: [...baseline] };
  const s = setup(evidenceCheck, recs, {
    shared, installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }),
    flags: (item) => item.id === items[1].id ? 'gap' : undefined,
    affects: nameArrivals,
    verify: (call) => ({ stands: !sentNames(call).includes(namedForFinding.at(-1)!.name) }),
    wanted: async (_dealId, ids) => recs.d1.filter((record) =>
      ids.includes(record.docId) && record.docId !== missingArrival.docId)
      .map((record) => ({ docId: record.docId, name: record.name, read: () => Buffer.from(record.name) })),
    away: (_dealId, ids) => ids.filter((id) => id === missingArrival.docId),
  });
  s.svc.cachesPrefix = true;
  s.svc.inputLimit = () => 200_000;
  s.svc.outputLimit = () => 48_000;
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const log = 'checks-pc-d1.jsonl';
  const seeded = shared.read(log)!.trimEnd().split('\n').map((line) => {
    const row = JSON.parse(line);
    if (row.item !== items[0].id || row.result !== 'ok') return line;
    row.where = baseline.map((record) => ({ docId: record.docId, loc: 'p. 1' }));
    return JSON.stringify(row);
  });
  shared.write(log, seeded.join('\n') + '\n');
  for (const [index, id] of findings.entries()) {
    const risk = risks[Math.floor(index / assets.length) % risks.length];
    await finding(s.repo, id, `${assetAt(index)}: ${risk}`, {
      sources: [{ doc: base.name, loc: 'p. 1', docId: base.docId }],
    });
  }
  s.calls.length = 0;
  recs.d1.push(...arrivals.slice(0, -1), keywordArrival);
  const pass = val(await s.ai.firstPass('d1'));
  return { ...s, shared, pass };
}

describe('arrival evidence at deal scale', () => {
  let result: Awaited<ReturnType<typeof evidence>>;
  beforeAll(async () => { result = await evidence(); }, 60_000);

  const itemCalls = (index: number, model: string) => result.calls.filter((call) =>
    call.model === model && itemsIn(call).some((item) => item.tag === items[index].id));

  it('verifies a finding against every named arrival, including the one that changes the result', () => {
    for (const model of ['fast', 'standard']) {
      const calls = result.verifyCalls.filter((call) => call.model === model);
      expect(calls.every((call) => sentNames(call).length <= 8)).toBe(true);
      expect(calls.flatMap(sentNames).sort()).toEqual(namesOf([base, ...namedForFinding]));
    }
    expect(result.pass.marked).toEqual([findings[0]]);
  });

  it('sends a settled item’s baseline and every arrival to both looks', () => {
    for (const model of ['fast', 'standard']) {
      const calls = itemCalls(0, model);
      expect(calls.map((call) => sentNames(call).length)).toEqual([8, 8, 5]);
      expect(calls.flatMap(sentNames).sort()).toEqual(namesOf([...baseline, ...namedForItem]));
    }
    const looks = checkLines(result.shared).flatMap((line) => line.looked?.items ?? []);
    const expected = [...baseline, ...namedForItem].map((record) => record.docId).sort();
    const look = looks.filter((entry) => entry.item === items[0].id).at(-1);
    expect(look).toMatchObject({ result: 'finding', same: false });
    expect(look?.docs.sort()).toEqual(expected);
    const check = checkLines(result.shared).filter((line) => line.item === items[0].id).at(-1);
    expect(check).toMatchObject({ result: 'finding', finding: expect.any(String) });
    expect(check?.docs?.sort()).toEqual(expected);
  });

  it('saves each target’s ordered arrival IDs on its own round piece', () => {
    const pieces = checkLines(result.shared).flatMap((line) => line.plan?.pieces ?? []);
    for (const [target, named] of targetArrivals) {
      const key = target === findings[0] ? `finding:${target}` : `item:${target}`;
      expect(pieces.filter((piece) => piece.key === key).at(-1)?.also).toEqual(named.map((record) => record.docId));
    }
  });

  it('reads a named arrival directly for a gap', () => {
    expect(allNames(itemCalls(1, 'fast'))).toContain(gapArrival.name);
  });

  it('leaves an item retryable when its named arrival cannot be sent', () => {
    const checks = checkLines(result.shared).filter((line) => line.item === items[2].id);
    expect(checks.at(-1)?.result).toBe('unsettled');
  });

  it('shows the last stored keyword in the arrival line', () => {
    const call = result.affectCalls.find((call) => affectsShown(call).docs.includes(keywordArrival.docId));
    const line = call?.prompt.split('\n').find((line) => line.startsWith(keywordArrival.docId));
    expect(line).toContain(keywords.at(-1));
  });
});

const nineSources = [base, ...arrivals.slice(0, 8)];
const sourceItem = items[0];
const places = nineSources.map((record) => ({ doc: record.docId, page: 1, quote: 'As the item requires.' }));
const sourceChecklist = () => ({ broad: [sourceItem], product: [], sector: [] });

function seedWideBaseline(shared: Mem, settled = [sourceItem], sources = nineSources) {
  const rows = settled.map((item, index) => ({
    v: 1, at: '2026-01-01T00:00:00Z', n: index + 1, pc: 'pc',
    item: item.id, text: item.text, result: 'ok',
    where: sources.map((record) => ({ docId: record.docId, loc: 'p. 1' })),
  }));
  shared.write('checks-pc-d1.jsonl', rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

it.each(['ok', 'weak'])('reads nine legacy sources with a final %s reply', async (last) => {
  const shared = new Mem();
  seedWideBaseline(shared);
  const reply = (call: Call) => last === 'weak' && sentNames(call).includes(nineSources[8].name)
    ? { items: [] }
    : evidenceCheck(call);
  const s = setup(reply, { d1: nineSources }, { shared, installId: 'pc', checklist: sourceChecklist });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const fast = s.calls.filter((call) => call.model === 'fast' && itemsIn(call).length);
  expect(fast.map((call) => sentNames(call).length)).toEqual([8, 1]);
  expect(fast.flatMap(sentNames).sort()).toEqual(namesOf(nineSources));
  const pieces = checkLines(shared).flatMap((line) => line.plan?.pieces ?? []);
  expect(pieces.find((piece) => piece.key === `item:${sourceItem.id}`)).toBeDefined();
  expect(pieces.find((piece) => piece.key === `item:${sourceItem.id}`)?.also).toBeUndefined();
  if (last === 'weak') {
    const look = checkLines(shared).flatMap((line) => line.looked?.items ?? []).at(-1);
    expect(look).toMatchObject({ result: 'weak', same: false });
    const check = checkLines(shared).filter((line) => line.item === sourceItem.id).at(-1);
    expect(check?.result).toBe('unsettled');
  }
});

it('sends all nine agent citations to Standard', async () => {
  let id: string | undefined;
  const shared = new Mem();
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag }) => ({
      id: tag, result: 'ok', where: listedIds(call).map((docId) => ({ doc: docId, page: 1 })),
    })),
  }), { d1: nineSources }, {
    checklist: sourceChecklist, shared, installId: 'pc',
    agent: (call) => {
      if (/This is turn 1 of/.test(call.prompt)) {
        id = /^(i_\w+): /m.exec(call.prompt)?.[1];
        return { tool: 'read', docs: nineSources.slice(0, 8).map((record) => `${record.folder}/${record.rel}`) };
      }
      if (/This is turn 2 of/.test(call.prompt)) {
        return { tool: 'read', docs: [`${nineSources[8].folder}/${nineSources[8].rel}`] };
      }
      return { items: [{ id, result: 'ok', where: places }] };
    },
  });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
  const standard = s.calls.filter((call) => call.model === 'standard' && itemsIn(call).length);
  expect(standard.map((call) => sentNames(call).length)).toEqual([8, 1]);
  expect(standard.flatMap(sentNames).sort()).toEqual(namesOf(nineSources));
  const checks = checkLines(shared).filter((line) => line.item === sourceItem.id);
  expect(checks.at(-1)?.where?.map((source: { docId: string }) => source.docId).sort())
    .toEqual(nineSources.map((record) => record.docId).sort());
});

const retryArrival = arrivals[0];

async function arrivalRetry(reply: (call: Call) => unknown, available = () => true) {
  const shared = new Mem();
  const recs = { d1: [base] };
  const s = setup(reply, recs, {
    shared, installId: 'pc', checklist: sourceChecklist,
    affects: () => ({ affected: [`${sourceItem.id} ${retryArrival.docId}`] }),
    wanted: async (_dealId, ids) => recs.d1.filter((record) =>
      ids.includes(record.docId) && (record !== retryArrival || available()))
      .map((record) => ({ docId: record.docId, name: record.name, read: () => Buffer.from(record.name) })),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  recs.d1.push(retryArrival);
  s.calls.length = 0;
  return { ...s, shared };
}

const okItems = (call: Call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })) });

it.each(['missing', 'too long'])('flags a baseline-only fast reply when a named arrival is %s', async (failure) => {
  const s = await arrivalRetry((call) => {
    if (failure === 'too long' && call.model === 'fast' && sentNames(call).includes(retryArrival.name)) {
      throw Object.assign(new Error('Request too long'), { code: 'toolong' });
    }
    return okItems(call);
  }, () => failure !== 'missing');
  val(await s.ai.firstPass('d1'));
  const fast = s.calls.filter((call) => call.model === 'fast');
  expect(sentNames(fast.at(-1)!)).toEqual([base.name]);
  const look = checkLines(s.shared).flatMap((line) => line.looked?.items ?? []).at(-1);
  expect(look).toMatchObject({ result: 'held', docs: [base.docId] });
  const standard = s.calls.filter((call) => call.model === 'standard');
  expect(allNames(standard)).toEqual(namesOf(failure === 'missing' ? [base] : [base, retryArrival]));
});

it.each(['missing', 'too long'])('leaves a baseline-only standard reply unsettled when an arrival is %s', async (
  failure,
) => {
  const s = await arrivalRetry((call) => {
    if (call.model === 'fast') return { items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'more' })) };
    if (failure === 'too long' && sentNames(call).includes(retryArrival.name)) {
      throw Object.assign(new Error('Request too long'), { code: 'toolong' });
    }
    return okItems(call);
  }, () => failure !== 'missing');
  val(await s.ai.firstPass('d1'));
  const standard = s.calls.filter((call) => call.model === 'standard');
  expect(sentNames(standard.at(-1)!)).toEqual([base.name]);
  const check = checkLines(s.shared).filter((line) => line.item === sourceItem.id).at(-1);
  expect(check?.result).toBe('unsettled');
});

it('sends the named arrival again when checking an item left out', async () => {
  let reply = okItems;
  const s = await arrivalRetry((call) => reply(call));
  reply = (call) => ({
    items: call.model === 'fast' ? itemsIn(call).map(({ tag }) => ({ id: tag, result: 'more' })) : [],
  });
  const quick = val(await s.ai.checkAll({ dealId: 'd1' }));
  expect(quick.unchecked?.items).toBe(1);
  expect(allNames(s.calls)).toEqual(namesOf([base, retryArrival]));
  // Seed the completed quick plan with a named arrival for the retry.
  const log = 'checks-pc-d1.jsonl';
  const lines = s.shared.read(log)!.trimEnd().split('\n').map((line) => {
    const row = JSON.parse(line);
    if (row.plan?.kind !== 'quick') return line;
    row.plan.pieces[0].also = [retryArrival.docId];
    return JSON.stringify(row);
  });
  s.shared.write(log, lines.join('\n') + '\n');
  s.calls.length = 0;
  reply = okItems;
  val(await s.ai.checkAll({ dealId: 'd1', only: 'left' }));
  expect(allNames(s.calls.filter((call) => call.model === 'fast'))).toEqual([retryArrival.name]);
});

it('does not credit an arrival from an unusable standard reply to a baseline-only retry', async () => {
  let available = true;
  const s = await arrivalRetry((call) => {
    if (call.model === 'fast') return { items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'more' })) };
    if (sentNames(call).includes(retryArrival.name)) {
      available = false;
      return { items: [] };
    }
    return okItems(call);
  }, () => available);
  val(await s.ai.firstPass('d1'));
  const standard = s.calls.filter((call) => call.model === 'standard');
  expect(standard.map(sentNames)).toEqual([namesOf([base, retryArrival]), [base.name]]);
  const check = checkLines(s.shared).filter((line) => line.item === sourceItem.id).at(-1);
  expect(check?.result).toBe('unsettled');
});

it('starts a first-pass piece without a look at the agent despite a wide earlier baseline', async () => {
  const shared = new Mem();
  seedWideBaseline(shared);
  const docList = nineSources.map((record) => record.docId);
  const id = 'r_00000000000000000000000000_ghost';
  const plan = {
    id, kind: 'first', by: 'ghost', label: 'Old laptop', docs: docsHash(docList), docList, block: 20,
    pieces: [{ key: `item:${sourceItem.id}`, text: sourceItem.text, reason: 'new', stage: 'check' }],
  };
  const rows = [{ plan }, { left: { round: id, pc: 'ghost' } }].map((row, index) =>
    JSON.stringify({ v: 1, at: '2026-11-01T09:00:00Z', pc: 'ghost', n: 9000 + index, ...row }));
  shared.write('checks-ghost-d1.jsonl', rows.join('\n') + '\n');
  const s = setup(okItems, { d1: nineSources }, { shared, installId: 'pc', checklist: sourceChecklist });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(s.agentCalls.length).toBeGreaterThan(0);
});

it('shares each of three fast chunks of 21 documents within each round block across 105 items', async () => {
  const shared = new Mem();
  const settled = items.slice(0, 105);
  seedWideBaseline(shared, settled, baseline);
  const log = 'checks-pc-d1.jsonl';
  shared.append(log, JSON.stringify({
    v: 1, at: '2026-01-01T00:00:00Z', n: 106, pc: 'pc',
    done: { items: settled.map((item) => item.id), docs: baseline.map((record) => record.docId) },
  }) + '\n');
  const s = setup(okItems, { d1: [...baseline, ...namedForItem] }, {
    shared, installId: 'pc', checklist: () => ({ broad: settled, product: [], sector: [] }),
    affects: (call) => {
      const shown = affectsShown(call);
      return { affected: shown.items.flatMap((id) => shown.docs.map((docId) => `${id} ${docId}`)) };
    },
  });
  s.svc.inputLimit = () => 200_000;
  s.svc.outputLimit = () => 200_000;
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const fast = s.calls.filter((call) => call.model === 'fast');
  // The round takes blocks of 20 items. Each block should read each chunk once.
  expect(fast.map((call) => sentNames(call).length)).toEqual(Array.from({ length: 6 }, () => [8, 8, 5]).flat());
  for (const item of settled) {
    const calls = fast.filter((call) => itemsIn(call).some(({ tag }) => tag === item.id));
    expect(calls.flatMap(sentNames).sort()).toEqual(namesOf([...baseline, ...namedForItem]));
  }
});

const citedItems = (call: Call) => ({
  items: itemsIn(call).map(({ tag }) => ({
    id: tag, result: 'ok', where: listedIds(call).map((docId) => ({ doc: docId, page: 1 })),
  })),
});

it('uses code-unit document order for wide chunks under a different collation', async () => {
  const shared = new Mem();
  seedWideBaseline(shared);
  const s = setup(citedItems, { d1: nineSources }, { shared, installId: 'pc', checklist: sourceChecklist });
  await deal(s.repo);
  const compare = String.prototype.localeCompare;
  const collation = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (
    this: string, ...args: Parameters<typeof compare>
  ) {
    const order = compare.apply(this, args);
    return this.startsWith('doc_') && args[0].startsWith('doc_') ? -order : order;
  });
  try {
    val(await s.ai.checkAll({ dealId: 'd1' }));
  } finally {
    collation.mockRestore();
  }
  const fast = s.calls.filter((call) => call.model === 'fast' && itemsIn(call).length);
  expect(fast.map(sentNames)).toEqual([namesOf(nineSources.slice(0, 8)), namesOf(nineSources.slice(8))]);
});

it('keeps narrow own-document calls separated by a wide item', async () => {
  const shared = new Mem();
  const [before, wide, after] = items;
  seedWideBaseline(shared, [wide]);
  const narrowRows = [before, after].map((item, index) => ({
    v: 1, at: '2026-01-01T00:00:00Z', n: index + 2, pc: 'pc',
    item: item.id, text: item.text, result: 'ok',
    where: [{ docId: nineSources[index].docId, loc: 'p. 1' }],
  }));
  shared.append('checks-pc-d1.jsonl', narrowRows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const s = setup(citedItems, { d1: nineSources }, {
    shared, installId: 'pc', checklist: () => ({ broad: [before, wide, after], product: [], sector: [] }),
    flags: () => 'gap',
  });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1' }));
  for (const model of ['fast', 'standard']) {
    const calls = s.calls.filter((call) => call.model === model && itemsIn(call).some(({ tag }) => tag !== wide.id));
    expect(calls.map((call) => [itemsIn(call).map(({ tag }) => tag), sentNames(call)])).toEqual([
      [[before.id], [nineSources[0].name]],
      [[after.id], [nineSources[1].name]],
    ]);
  }
});

it.each(['ok', 'halved', 'none', 'unsendable', 'refused'])('combines a wide look with %s batches', async (mode) => {
  const shared = new Mem();
  seedWideBaseline(shared);
  const missing = nineSources.at(-1)!;
  const s = setup((call) => {
    const tooLong = mode === 'halved' && sentNames(call).length > 4;
    if (tooLong || (mode === 'refused' && sentNames(call).includes(nineSources[0].name))) {
      throw Object.assign(new Error('Request too long'), { code: 'toolong' });
    }
    if (mode === 'none') {
      return { items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'more', need: 'the reserve' })) };
    }
    return citedItems(call);
  }, { d1: nineSources }, {
    shared, installId: 'pc', checklist: sourceChecklist,
    wanted: async (_dealId, ids) => nineSources
      .filter((record) => ids.includes(record.docId) && (mode !== 'unsendable' || record !== missing))
      .map((record) => ({ docId: record.docId, name: record.name, read: () => Buffer.from(record.name) })),
    flags: () => 'gap',
  });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const lines = checkLines(shared);
  const look = lines.flatMap((line) => line.looked?.items ?? []).at(-1);
  const check = lines.filter((line) => line.item === sourceItem.id).at(-1);
  if (mode === 'none') {
    expect(look).toMatchObject({ result: 'gap', same: false });
    expect(s.agentCalls.length).toBeGreaterThan(0);
    expect(check?.result).toBe('gap');
    return;
  }
  if (mode === 'refused') {
    expect(check).toMatchObject({ result: 'unsettled', why: expect.stringMatching(/too long to send/i) });
    return;
  }
  if (mode === 'unsendable') {
    expect(check).toMatchObject({ result: 'unsettled', why: expect.stringMatching(/document.*could not be read/i) });
    return;
  }
  expect(look).toMatchObject({ result: 'ok', same: true });
  const cited = look?.where?.map((source: { docId: string }) => source.docId).sort();
  expect(cited).toEqual(nineSources.map(({ docId }) => docId).sort());
  if (mode === 'halved') {
    expect(s.calls.filter((call) => call.model === 'fast').map((call) => sentNames(call).length))
      .toEqual([8, 4, 4, 1]);
  }
});
