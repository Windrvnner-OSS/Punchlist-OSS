// @vitest-environment node
import { StandInService } from '../../src/backend/service';
import { nodeAi } from '../../src/backend/ai';
import { pc } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { memRepo } from '../adapters/memRepo';
import { docsHash, type RoundDef } from '../../src/backend/rounds';
import * as checklistDispatch from '../../src/backend/checklistDispatch';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { checkUnusable } from '../../src/backend/checklistEvidence';
import { combineOwnLooks, groupOwnChunks, keepBatchRejection } from '../../src/backend/ownReads';
import {
  affectsShown, checkLines, deal, itemsIn, recordsIn, listedIds, Mem, OK, sentNames, setup, val,
  type Call,
} from './reviewKit';
import {
  allNames, arrivals, base, baseline, evidence, evidenceCheck, findings, gapArrival, items,
  namedForFinding, namedForItem, namesOf,
} from './arrivalEvidenceKit';

import { citedItems, nineSources, quotedPlace, seedBaseline, sourceItem } from './ownReadsKit';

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

  it('reads a named arrival directly for a gap', () => {
    expect(allNames(itemCalls(1, 'fast'))).toContain(gapArrival.name);
  });

  it('leaves an item retryable when its named arrival cannot be sent', () => {
    const checks = checkLines(result.shared).filter((line) => line.item === items[2].id);
    expect(checks.at(-1)?.result).toBe('unsettled');
  });
});

const places = nineSources.map((record) => quotedPlace(record.docId));
const sourceChecklist = () => ({ broad: [sourceItem], product: [], sector: [] });

it('folds checklist replies in item order', async () => {
  const shared = new Mem();
  const selected = items.slice(0, 3);
  const [first, second, third] = selected.map(({ id }) => id);
  seedBaseline(shared, selected, () => [base]);
  const s = setup((call) => ({
    items: citedItems(call).items.reverse().map((row) =>
      row.id === second ? { id: second, result: 'more', need: 'The executed schedule' } : row),
  }), { d1: [base] }, {
    shared, installId: 'pc', checklist: () => ({ broad: selected, product: [], sector: [] }),
  });
  try {
    await deal(s.repo);
    val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    const nextLookIds = s.agentCalls.filter(({ prompt }) => prompt.includes('This is turn 1 of'))
      .flatMap(({ prompt }) => recordsIn(prompt).map(({ tag }) => tag));
    const foldedIds = checkLines(shared).slice(selected.length).flatMap(({ item }) => item ? [item] : []);
    expect(foldedIds).toEqual([first, third, second]);
    expect(nextLookIds).toEqual([second]);
  } finally {
    await s.ai.close();
  }
});

it('sends every baseline file to each item when a shared-document batch rolls over', async () => {
  const shared = new Mem();
  const settled = items.slice(0, 105);
  const evidenceSets = [[base, ...arrivals.slice(0, 7)], [base, ...arrivals.slice(7, 14)]];
  const sourcesByItem = new Map(settled.map((item, index) => [item.id, evidenceSets[index % 2]]));
  seedBaseline(shared, settled, (item) => sourcesByItem.get(item.id)!);
  const s = setup(evidenceCheck, { d1: [base, ...arrivals.slice(0, 14)] }, {
    shared, installId: 'pc', checklist: () => ({ broad: settled, product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const fast = s.calls.filter((call) => call.model === 'fast' && itemsIn(call).length);
  for (const item of settled) {
    const calls = fast.filter((call) => itemsIn(call).some(({ tag }) => tag === item.id));
    expect(calls.map(sentNames), item.text).toEqual([namesOf(sourcesByItem.get(item.id)!)]);
  }
});

it.each(['ok', 'weak'])('reads nine legacy sources with a final %s reply', async (last) => {
  const shared = new Mem();
  seedBaseline(shared);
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
      id: tag, result: 'ok', where: listedIds(call).map(quotedPlace),
    })),
  }), { d1: nineSources }, {
    checklist: sourceChecklist, shared, installId: 'pc',
    agent: (call) => {
      if (/This is turn 1 of/.test(call.prompt)) {
        id = recordsIn(call.prompt)[0]?.tag;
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

async function arrivalRetry(reply: (call: Call) => unknown, available = () => true, departAfterPlan = false) {
  const shared = new Mem();
  const recs = { d1: [base] };
  let gone: typeof recs.d1 = [];
  if (departAfterPlan) {
    const append = shared.append.bind(shared);
    vi.spyOn(shared, 'append').mockImplementation((name, text) => {
      append(name, text);
      if (!text.includes('"plan":') || !text.includes(`"also":["${retryArrival.docId}"]`)) return;
      gone = [retryArrival];
    });
  }
  const s = setup(reply, recs, {
    shared, installId: 'pc', checklist: sourceChecklist, goneRecords: () => gone,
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

it('names a departed triggering arrival and judges on the surviving baseline', async () => {
  const s = await arrivalRetry(okItems, () => true, true);
  val(await s.ai.firstPass('d1'));
  const lines = checkLines(s.shared);
  expect(lines.flatMap((line) => line.plan?.pieces ?? []).at(-1)?.also).toEqual([retryArrival.docId]);
  const look = lines.flatMap((line) => line.looked?.items ?? []).at(-1);
  expect(look).toMatchObject({ result: 'ok', docs: [base.docId] });
  const [item] = val(await s.ai.checklist('d1'));
  expect(item).toMatchObject({ result: 'satisfied', why: expect.stringContaining(retryArrival.name) });
});

it.each(['missing', 'too long'])('flags a baseline-only fast reply when a named arrival is %s', async (failure) => {
  const s = await arrivalRetry((call) => {
    if (failure === 'too long' && call.model === 'fast' && sentNames(call).includes(retryArrival.name)) {
      throw Object.assign(new Error('Request too long'), { code: 'toolong' });
    }
    return okItems(call);
  }, () => failure !== 'missing');
  val(await s.ai.firstPass('d1'));
  const fast = s.calls.filter((call) => call.model === 'fast');
  expect(fast.flatMap(sentNames).includes(base.name)).toBe(failure !== 'missing');
  const look = checkLines(s.shared).flatMap((line) => line.looked?.items ?? []).at(-1);
  expect(look).toMatchObject({ result: 'held', docs: failure === 'missing' ? [] : [base.docId] });
  const standard = s.calls.filter((call) => call.model === 'standard');
  expect(allNames(standard)).toEqual(namesOf(failure === 'missing' ? [] : [base, retryArrival]));
  if (failure === 'too long') {
    const [item] = val(await s.ai.checklist('d1'));
    expect(item.result).toBe('satisfied');
    expect(item.why).toBeUndefined();
  }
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
  expect(standard.length ? sentNames(standard.at(-1)!) : [])
    .toEqual(failure === 'missing' ? [] : [retryArrival.name]);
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
  expect(standard.map(sentNames)).toEqual([namesOf([base, retryArrival])]);
  const check = checkLines(s.shared).filter((line) => line.item === sourceItem.id).at(-1);
  expect(check?.result).toBe('unsettled');
});

it('starts a first-pass piece without a look at the agent despite a wide earlier baseline', async () => {
  const shared = new Mem();
  seedBaseline(shared);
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
  seedBaseline(shared, settled, () => baseline);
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

it('uses code-unit document order for wide chunks under a different collation', async () => {
  const shared = new Mem();
  seedBaseline(shared);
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
  seedBaseline(shared, [wide]);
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
  seedBaseline(shared);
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
    expect(check).toMatchObject({ result: 'unsettled', why: expect.stringContaining(missing.name) });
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

it('keeps weak replies and uses the latest successful conclusion', () => {
  const first = { kind: 'ok' as const, where: [{ doc: base.name, docId: base.docId, loc: 'p. 1' }] };
  const second = { kind: 'ok' as const, where: [{ doc: arrivals[0].name, docId: arrivals[0].docId, loc: 'p. 2' }] };
  const weak = { kind: 'weak' as const, why: 'A batch failed.' };
  const finding = { kind: 'finding' as const, title: 'Issue', workstream: 'Legal', body: [], sources: [] };
  expect(combineOwnLooks(first, second)).toEqual({ kind: 'ok', where: [...first.where, ...second.where] });
  expect(combineOwnLooks(first, weak)).toBe(weak);
  expect(combineOwnLooks(weak, finding)).toBe(weak);
  expect(combineOwnLooks(finding, weak)).toBe(weak);
  expect(combineOwnLooks(finding, second)).toBe(second);
});

it('keeps an earlier finding when only an unshown citation invalidates a later batch', () => {
  const finding = { kind: 'finding' as const, title: 'Issue', workstream: 'Legal', body: [], sources: [] };
  const rejected = { kind: 'weak' as const, why: 'Unshown citation.', unshownCitation: true as const };
  const contrary = { kind: 'ok' as const, where: [{ doc: base.name, docId: base.docId, loc: 'p. 1' }] };
  const kept = combineOwnLooks(finding, rejected);
  expect(kept).toBe(finding);
  expect(combineOwnLooks(kept, contrary)).toBe(contrary);
  const failed = { kind: 'weak' as const, why: 'The reply was empty.' };
  expect(combineOwnLooks(finding, keepBatchRejection(rejected, failed))).toBe(failed);
});

it('validates a carried citation only for its own item while the document is present', () => {
  const carried = { dealId: 'd1', rec: base };
  let present = true;
  const unusable = checkUnusable(
    [{ id: 'first' }, { id: 'second' }], () => [],
    (id) => id === 'first' && present ? [carried] : [], () => [], (rec) => rec.name,
  );
  const answer = (id: string) => JSON.stringify({
    items: [{ id, result: 'ok', where: [{ doc: base.docId, page: 1 }] }],
  });
  expect(unusable(answer('first'))).toBe(false);
  expect(unusable(answer('second'))).toContain(base.docId);
  present = false;
  expect(unusable(answer('first'))).toContain(base.docId);
});

it('groups identical chunks in document ID order without changing the source lists', () => {
  const [first, second] = items;
  const reversed = [...nineSources].reverse();
  const own = new Map([[first.id, reversed], [second.id, nineSources]]);
  expect(groupOwnChunks([first, second], own, 8).map(({ items, docs }) => ({ items, docs }))).toEqual([
    { items: [first, second], docs: nineSources.slice(0, 8) },
    { items: [first, second], docs: nineSources.slice(8) },
  ]);
  expect(reversed).toEqual([...nineSources].reverse());
});

it('carries an earlier checklist finding into the next batch and accepts the final conclusion', async () => {
  const shared = new Mem();
  seedBaseline(shared);
  const earlier = 'Earlier evidence does not satisfy this item.';
  const later = nineSources.at(-1)!;
  const s = setup((call) => {
    const ids = listedIds(call);
    if (ids.includes(later.docId)) {
      expect(call.prompt).toContain(earlier);
      return citedItems(call);
    }
    return {
      items: itemsIn(call).map(({ tag }) => ({
        id: tag, result: 'finding', title: 'Coverage is incomplete', workstream: 'Legal',
        body: [`${earlier} [^1]`], sources: ids.slice(0, 1).map(quotedPlace),
      })),
    };
  }, { d1: nineSources }, { shared, installId: 'pc', checklist: sourceChecklist });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const look = checkLines(shared).flatMap((line) => line.looked?.items ?? []).at(-1);
  expect(look).toMatchObject({ result: 'ok', same: true });
});

it('carries the first half into the second when a narrow explicit check is refused', async () => {
  const shared = new Mem();
  const pair = nineSources.slice(0, 2);
  seedBaseline(shared, [sourceItem], () => pair);
  const earlier = 'The first term is not supported.';
  const s = setup((call) => {
    const ids = listedIds(call);
    if (ids.length > 1) throw Object.assign(new Error('Request too long'), { code: 'toolong' });
    if (ids.includes(pair[1].docId)) {
      expect(call.prompt).toContain(earlier);
      return citedItems(call);
    }
    return { items: itemsIn(call).map(({ tag }) => ({
      id: tag, result: 'finding', title: 'Coverage is incomplete', workstream: 'Legal',
      body: [`${earlier} [^1]`], sources: ids.slice(0, 1).map(quotedPlace),
    })) };
  }, { d1: pair }, { shared, installId: 'pc', checklist: sourceChecklist });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
  const check = checkLines(shared).filter((line) => line.item === sourceItem.id).at(-1);
  expect(check).toMatchObject({ result: 'ok' });
  expect(check?.docs?.sort()).toEqual(pair.map(({ docId }) => docId).sort());
});

function seedWideNamedRound(
  records: ReturnType<typeof roomAtScale>['records'], rows: typeof items, namedId: string,
) {
  const shared = new Mem();
  const docList = records.map(({ docId }) => docId);
  const plan: RoundDef = {
    id: 'r_wide', by: 'peer', kind: 'quick', docs: docsHash(docList), docList,
    sample: { percent: 10, least: 5 }, block: 1,
    pieces: rows.map(({ id, text }) => ({
      key: `item:${id}`, text, stage: 'check', reason: 'new', ...(id === rows[0].id ? { also: [namedId] } : {}),
    })),
  };
  const entry = { v: 1, at: records[0].at, pc: 'peer', n: 1, plan };
  shared.append('checks-peer-d1.jsonl', JSON.stringify(entry) + '\n');
  return shared;
}

function wideStandardService(
  records: ReturnType<typeof roomAtScale>['records'], rows: typeof items, ordered: typeof records,
) {
  const [missing, common, namedSuffix, candidateSuffix] = ordered;
  const [namedRow, candidateRow, unrelated] = rows;
  const place = (doc: (typeof records)[number]) => ({
    doc: doc.docId, page: 1, quote: `Contract ${records.indexOf(doc)}`,
  });
  const asks: { items: string[]; docs: string[] }[] = [];
  let agentReplied = false;
  const service = new StandInService((call) => {
    if (call.prompt.startsWith('Describe the document')) return JSON.stringify({ summary: 'Terms', keywords: [] });
    const turn = /This is turn ([12]) of/.exec(call.prompt);
    if (turn) {
      const group = turn[1] === '1' ? [missing, common] : [namedSuffix, candidateSuffix];
      return JSON.stringify({ tool: 'read', docs: group.map(({ rel }) => `vdr/${rel}`) });
    }
    if (call.prompt.includes('This is turn 3 of')) {
      agentReplied = true;
      const result = (id: string, suffix: typeof namedSuffix) => ({
        id, result: 'ok', where: [missing, common, suffix].map(place),
      });
      return JSON.stringify({ items: [
        result(namedRow.id, namedSuffix), result(candidateRow.id, candidateSuffix),
        { id: unrelated.id, result: 'gap' },
      ] });
    }
    const asked = itemsIn(call).map(({ tag }) => tag);
    if (asked.length && !agentReplied) {
      return JSON.stringify({ items: asked.map((id) => ({ id, result: 'more', need: 'Check supporting terms' })) });
    }
    const sent = records.filter(({ name }) => call.files.some((file) => file.name.endsWith(`__${name}`)));
    if (asked.length) asks.push({ items: asked, docs: sent.map(({ docId }) => docId).sort() });
    return JSON.stringify({ items: asked.map((id) => ({ id, result: 'ok', where: sent.slice(-1).map(place) })) });
  });
  return { service, asks, agentReplied: () => agentReplied };
}

it.each([false, true])('pools named and candidate owners in one Standard attempt (lost=%s)', async (lost) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Permit.pdf', 'Schedule.pdf', 'License.pdf'], 4);
  const [missing, common, namedSuffix, candidateSuffix] = [...records].sort((a, b) => a.docId.localeCompare(b.docId));
  const [namedRow, candidateRow, unrelated] = items.slice(0, 3);
  const shared = seedWideNamedRound(records, [namedRow, candidateRow, unrelated], namedSuffix.docId);
  const ordered = [missing, common, namedSuffix, candidateSuffix];
  const { service, asks, agentReplied } = wideStandardService(records, [namedRow, candidateRow, unrelated], ordered);
  const { docs, keeper } = pc(root, 'office', service);
  const confirm = docs.confirmPresent;
  const reason = `${missing.name}: The file is only on another PC.`;
  let away = false;
  docs.confirmPresent = async (dealId, ids) => {
    const checked = await confirm(dealId, ids);
    if (lost && agentReplied() && ids.length === 2 && ids.includes(missing.docId) && ids.includes(common.docId)) {
      away = true;
    }
    if (!away || !ids.includes(missing.docId)) return checked;
    const present = checked.present.filter((id) => id !== missing.docId);
    return { present, missing: [{ docId: missing.docId, reason }] };
  };
  const repo = memRepo();
  const ai = nodeAi({
    docs, keeper, shared, service, repo, installId: 'office', width: 2,
    checklist: () => ({ broad: [namedRow, candidateRow, unrelated], product: [], sector: [] }),
    retry: { sleep: async () => {} },
  });
  const dispatch = vi.spyOn(checklistDispatch, 'dispatchChecklistRows');
  try {
    await deal(repo);
    val(await ai.checkAll({ dealId: 'd1' }));
    const first = dispatch.mock.calls.find(([input]) => input.using.some(({ rec }) => rec.docId === missing.docId));
    const owners = [candidateRow.id, namedRow.id];
    expect(first?.[0].items.map(({ id }) => id)).toEqual(owners);
    expect(asks[0]?.items).toEqual(owners);
    expect(asks.map(({ docs }) => docs)).toEqual([
      lost ? [common.docId] : [missing.docId, common.docId],
      [namedSuffix.docId], [candidateSuffix.docId],
    ]);
    const results = new Map(checkLines(shared).filter(({ item }) => item).map((line) => [line.item, line]));
    expect(results.get(namedRow.id)?.result).toBe('ok');
    expect(results.get(candidateRow.id)?.result).toBe('ok');
    if (lost) {
      expect(results.get(namedRow.id)?.why).toContain(reason);
      expect(results.get(candidateRow.id)?.why).toContain(reason);
    }
    expect(results.get(unrelated.id)?.why ?? '').not.toContain(reason);
  } finally {
    dispatch.mockRestore();
    await ai.close();
  }
});
