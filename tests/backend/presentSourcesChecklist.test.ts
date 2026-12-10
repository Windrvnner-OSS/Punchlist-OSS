// @vitest-environment node
import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { dispatchChecklistRows, dispatchSingleChecklistRow } from '../../src/backend/checklistDispatch';
import { uploadNotices, type SourceLossLedger } from '../../src/backend/checklistLosses';
import { causeOf } from '../../src/backend/aiFailure';
import { checklistRun } from '../../src/backend/checklistRunState';
import { createListedSend } from '../../src/backend/listedSend';
import { modelDocumentListing } from '../../src/backend/modelDocumentListing';
import { modelSourceLoading } from '../../src/backend/modelSourceLoading';
import { confirmPrepared, sourceKey } from '../../src/backend/presentSources';
import { collectHandfulPart } from '../../src/backend/handfulParts';
import { inParts } from '../../src/backend/parts';
import { docHandle } from '../../src/backend/recordIds';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { Mem, memRepo } from '../adapters/memRepo';
import { keepLines, pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { checkLines, deal, itemsIn, seedCheckBaseline } from './reviewKit';

const cutoff = vi.hoisted(() => ({ stuckParts: 3 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get stuckParts() { return cutoff.stuckParts; } };
  return { ...actual, control: { ...actual.control, limits } };
});

it.each([false, true])('holds only the checklist item with unavailable explicit evidence (deep=%s)', async (deep) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Permit.pdf']);
  const [agreement, amendment, permit] = records;
  keepLines(root, [agreement, { ...amendment, pc: 'remote' }, ...records.slice(2)]);
  const shared = new Mem();
  const affected = { id: 'affected', text: 'Confirm the agreement terms' };
  const independent = { id: 'independent', text: 'Confirm the permit' };
  seedCheckBaseline(shared, [affected, independent], (item) => item === affected ? [agreement, amendment] : [permit]);
  const judged = new Set<string>();
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    for (const { tag } of items) judged.add(tag);
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'ok',
        where: tag === affected.id ? [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }]
          : [{ doc: permit.docId, page: 1, quote: 'Contract 2' }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc',
    checklist: () => ({ broad: [affected, independent], sector: [], product: [] }),
    retry: { sleep: async () => {} },
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep }));
    expect([...judged]).toEqual([independent.id]);
    const checked = val(await ai.checklist('d1'));
    expect(checked.find(({ id }) => id === affected.id)?.result).toBe('unsettled');
    const checks = shared.read('checks-pc-d1.jsonl');
    expect(checks).toContain(amendment.name);
  } finally {
    await ai.close();
  }
});

it.each(['during call', 'confirmed departed'])('handles an explicit file lost %s', async (mode) => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf']);
  const [agreement, amendment] = records;
  if (mode === 'confirmed departed') {
    fs.unlinkSync(path.join(room, amendment.rel));
    keepLines(root, [...records, {
      v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: amendment.docId,
      left: { folder: room, rel: amendment.rel },
    }]);
  }
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  seedCheckBaseline(shared, [item], () => [agreement, amendment]);
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (items.length) fs.rmSync(path.join(room, amendment.rel), { force: true });
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'ok', where: [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc',
    checklist: () => ({ broad: [item], sector: [], product: [] }),
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    const [checked] = val(await ai.checklist('d1'));
    const result = mode === 'confirmed departed' ? 'satisfied' : 'unsettled';
    expect(checked).toMatchObject({ result, why: expect.stringContaining(amendment.name) });
  } finally {
    await ai.close();
  }
});


it.each([
  { route: 'packed glance', width: 2, deep: false, cause: 'The pages could not be read.' },
  { route: 'wide glance', width: 1, deep: false, cause: 'The file is only on another PC.' },
  { route: 'standard check', width: 2, deep: true, cause: 'The pages could not be read.' },
])('holds an explicit source lost during the $route', async ({ width, deep, cause }) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf'], 2);
  const [agreement, amendment] = records;
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  seedCheckBaseline(shared, [item], () => records);
  let lost = false;
  let seenAmendment = false;
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (!seenAmendment && call.files.some(({ name }) => name.endsWith(amendment.name))) {
      seenAmendment = true;
      lost = true;
    }
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'ok',
        where: call.files.some(({ name }) => name.endsWith(agreement.name))
          ? [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }]
          : [{ doc: amendment.docId, page: 1, quote: 'Contract 1' }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const wanted = docs.wanted;
  docs.wanted = (dealId, ids, mode) => {
    // If Standard incorrectly retries the held item, the source is available on the new attempt.
    if (deep && mode === 'model' && ids.includes(amendment.docId)) lost = false;
    return wanted(dealId, ids, mode);
  };
  const confirm = docs.confirmPresent;
  docs.confirmPresent = async (dealId, ids) => {
    const found = await confirm(dealId, ids);
    if (!lost || !ids.includes(amendment.docId)) return found;
    return {
      present: found.present.filter((id) => id !== amendment.docId),
      missing: [{ docId: amendment.docId, reason: `${amendment.name}: ${cause}` }],
    };
  };
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc', width,
    checklist: () => ({ broad: [item], sector: [], product: [] }),
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep }));
    if (!deep) {
      const looks = checkLines(shared).flatMap(({ looked }) => looked?.items ?? []);
      expect(looks).toContainEqual(expect.objectContaining({ item: item.id, result: 'held' }));
    }
    expect(val(await ai.checklist('d1'))[0]).toMatchObject({
      result: 'unsettled', why: expect.stringContaining(amendment.name),
    });
  } finally {
    await ai.close();
  }
});

it.each([
  { overturn: false, result: 'finding' },
  { overturn: true, result: 'satisfied' },
])('checks three explicit batches (overturn=$overturn)', async ({ overturn, result }) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Permit.pdf']);
  const evidence = records.slice(0, 3);
  const batches = [...evidence].sort((left, right) => left.docId.localeCompare(right.docId, 'en-US'));
  const [support, , last] = batches;
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  const shared = new Mem();
  seedCheckBaseline(shared, [item], () => evidence);
  const opened = new Map<string, string>();
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (items.length) {
      expect(call.files).toHaveLength(1);
      const { name } = call.files[0];
      if (!opened.has(name)) opened.set(name, call.prompt);
    }
    const changed = overturn && call.files.some(({ name }) => name.endsWith(last.name));
    const row = changed
      ? { result: 'ok', where: [{ doc: last.docId, page: 1, quote: `Contract ${evidence.indexOf(last)}` }] }
      : {
        result: 'finding', title: 'The terms differ', workstream: 'Legal', body: ['The contract terms differ. [1]'],
        sources: [{ doc: support.docId, page: 1, quote: `Contract ${evidence.indexOf(support)}` }],
      };
    return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, ...row })) });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc', width: 1,
    checklist: () => ({ broad: [item], sector: [], product: [] }),
    retry: { sleep: async () => {} },
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect([...opened.keys()].map((name) => batches.find((doc) => name.endsWith(doc.name))?.docId))
      .toEqual(batches.map(({ docId }) => docId));
    expect([...opened.values()][1]).toContain('The terms differ');
    expect(val(await ai.checklist('d1'))[0]?.result).toBe(result);
  } finally {
    await ai.close();
  }
});

it.each(['departed', 'unshown'] as const)('rejects later checklist citations to a %s source', async (mode) => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Other.pdf']);
  const [first, second] = records.slice(0, 2).sort((left, right) => left.docId < right.docId ? -1 : 1);
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  seedCheckBaseline(shared, [item], () => [first, second]);
  let later = false;
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (!items.length) return JSON.stringify({ items: [] });
    const firstBatch = call.files.some(({ name }) => name.endsWith(first.name));
    if (!firstBatch) {
      later = true;
      if (mode === 'departed') fs.rmSync(path.join(room, first.rel), { force: true });
    }
    const source = firstBatch || mode === 'departed' ? first : records[2];
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'finding', title: firstBatch ? 'The terms differ' : 'A different problem',
        workstream: 'Legal', body: ['The terms differ. [1]'],
        sources: [{ doc: source.docId, page: 1, quote: `Contract ${records.indexOf(source)}` }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const confirm = docs.confirmPresent;
  let checkedLostCitation = false;
  docs.confirmPresent = (dealId, ids) => {
    if (later && ids.length === 1 && ids[0] === first.docId) checkedLostCitation = true;
    return confirm(dealId, ids);
  };
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc', width: 1,
    checklist: () => ({ broad: [item], sector: [], product: [] }),
    retry: { sleep: async () => {} },
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect(later).toBe(true);
    const [checked] = val(await ai.checklist('d1'));
    if (mode === 'departed') {
      expect(checked.result).toBe('unsettled');
      // A lost carried source must be removed before the separate fitted-citation check.
      expect(checkedLostCitation).toBe(false);
    } else {
      expect(checked.result).toBe('finding');
      const saved = val(await repo.get('finding', checked.findingId!));
      expect(saved?.envelope.data).toMatchObject({
        title: 'The terms differ', sources: [{ docId: first.docId }],
      });
    }
  } finally {
    await ai.close();
  }
});

function listedChecklistRoom(names = ['Agreement.pdf', 'Permit.pdf'], paired = false) {
  const { root, records } = roomAtScale(names, names.length);
  const pairs = paired ? new Map([[records[1].docId, records[0].docId]]) : new Map();
  const svc = new StandInService();
  const { docs, keeper } = pc(root, 'office', svc);
  const { load } = modelSourceLoading({ docs, keeper }, () => {});
  const send = modelDocumentListing({
    load, records: docs.records, confirm: docs.confirmPresent, describe: () => {}, missing: () => {},
    path: () => (rec) => rec.name, room: () => '', shut: () => new Set(), annotations: async () => [],
    blackline: () => '', kinds: () => ({ pairs, against: new Map(), candidates: new Map() }),
  });
  const listed = createListedSend({ records: docs.records, where: (rec) => rec.name, docHandle, send });
  const prepare = (selected = records, model = 'standard') =>
    listed(selected.map((rec) => ({ dealId: 'd1', rec })), false, { listed: 0, halvings: 0 }, model);
  return { svc, docs, records, prepare };
}

it('reports a classified upload loss to its first checklist consumer', async () => {
  const { svc, docs, records, prepare } = listedChecklistRoom();
  const [bad, good] = records;
  const error = Object.assign(new Error('Could not read  pages\nInvalid format'), { status: 415 });
  const upload = svc.upload.bind(svc);
  svc.upload = (input) => input.name.endsWith(bad.name) ? Promise.reject(error) : upload(input);
  const prepared = await checklistRun.run({ losses: new Map(), keep: () => {} }, () => prepare());
  const exclusion = prepared.preparation.excluded;
  expect(exclusion?.get(sourceKey('d1', bad.docId))).toEqual([{ kind: 'upload', name: bad.name, reason: error }]);
  expect(error).toMatchObject({ provider: expect.any(String), model: 'standard' });
  expect(prepared.got.map(({ rec }) => rec.docId)).toEqual([good.docId]);
  expect(prepared.files).toHaveLength(1);
  expect(docs.records('d1').find(({ docId }) => docId === bad.docId)?.failedSends)
    .toMatchObject({ error: 'Could not read  pages\nInvalid format', tries: 1 });
});

it('keeps a previous upload failure out of an independent dispatch', async () => {
  const { svc, records, prepare } = listedChecklistRoom();
  const [bad, good] = records;
  const upload = svc.upload.bind(svc);
  const error = Object.assign(new Error('Unsupported format'), { status: 415 });
  svc.upload = (input) => input.name.endsWith(bad.name) ? Promise.reject(error) : upload(input);
  const key = sourceKey('d1', bad.docId);
  await checklistRun.run({ losses: new Map(), keep: () => {} }, async () => {
    const affected = await prepare([bad, good]);
    expect(affected.preparation.excluded?.get(key)?.[0]?.reason).toBe(error);
    const independent = await prepare([good]);
    expect([...independent.preparation.excluded?.keys() ?? []]).toEqual([]);
    expect(independent.preparation.excluded?.get(key)).toBeUndefined();
    expect(independent.got.map(({ rec }) => rec.docId)).toEqual([good.docId]);
  });
});

it('links a dropped comparison to its clean upload error', async () => {
  const { svc, docs, records, prepare } = listedChecklistRoom(['Clean.pdf', 'Blackline.pdf', 'Agreement.pdf'], true);
  const [clean, comparison, agreement] = records;
  const message = 'Could not read  pages\nInvalid format';
  const error = Object.assign(new Error(message), { status: 415 });
  const upload = svc.upload.bind(svc);
  svc.upload = (input) => input.name.endsWith(clean.name) ? Promise.reject(error) : upload(input);
  const losses: SourceLossLedger = new Map();
  const checked = await checklistRun.run({ losses, keep: () => {} }, async () => {
    const { files, listing: prompt, preparation } = await prepare();
    return dispatchSingleChecklistRow(preparation, records.map((rec) => ({ dealId: 'd1', rec })), () =>
      confirmPrepared({ files, prompt, preparation }, docs.confirmPresent, () => {}));
  });
  expect(checked.files).toHaveLength(1);
  expect(checked.prompt).toContain(agreement.name);
  expect(checked.prompt).not.toContain(comparison.name);
  expect(uploadNotices(losses, 'd1', new Set([comparison.docId]))).toEqual([
    `${comparison.name}: ${clean.name}: ${causeOf(error)}`,
  ]);
  expect(losses.has(sourceKey('d1', comparison.docId))).toBe(false);
  expect(error).toMatchObject({ provider: expect.any(String), model: 'standard', message });
  const [loss] = losses.get(sourceKey('d1', clean.docId)) ?? [];
  expect(loss?.kind === 'upload' && loss.reason).toBe(error);
  expect(docs.records('d1').find(({ docId }) => docId === clean.docId)?.failedSends)
    .toMatchObject({ error: message, tries: 1 });
});

it('does not re-upload an excluded identity in later groups or tiers', async () => {
  const { svc, docs, records, prepare } = listedChecklistRoom();
  const [bad, good] = records;
  const key = sourceKey('d1', bad.docId);
  const message = 'Could not read  pages\nInvalid format';
  const upload = svc.upload.bind(svc);
  const refusals: Error[] = [];
  svc.upload = async (input) => {
    if (!input.name.endsWith(bad.name)) return upload(input);
    const error = Object.assign(new Error(message), { status: 415 });
    refusals.push(error);
    throw error;
  };
  const run = () => ({ losses: new Map(), keep: () => {} });
  const groups = await checklistRun.run(run(), async () => [
    await prepare([bad, good]),
    await prepare([bad]),
    await prepare([good, bad], 'thorough'),
  ]);
  expect(refusals).toHaveLength(1);
  expect(groups[1].files).toEqual([]);
  expect(groups[1].preparation.missing.size).toBe(0);
  for (const group of groups) {
    const reason = group.preparation.excluded?.get(key)?.[0]?.reason;
    expect(reason).toBe(refusals[0]);
    expect(reason).toMatchObject({ message, model: 'standard' });
  }
  const failed = () => docs.records('d1').find(({ docId }) => docId === bad.docId)?.failedSends;
  expect(failed()).toMatchObject({ error: message, tries: 1 });
  await checklistRun.run(run(), () => prepare());
  expect(refusals).toHaveLength(2);
  expect(failed()).toMatchObject({ error: message, tries: 2 });
});

it('reports the exact upload loss to narrow and wide owners without an empty evidence ask', async () => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Permit.pdf', 'Lease.pdf'], 3);
  const [bad, good, other] = records;
  const shared = new Mem();
  const items = [
    { id: 'narrow', text: 'Review the agreement' },
    { id: 'wide', text: 'Review the agreement, permit and lease' },
    { id: 'mixed', text: 'Review the agreement and permit' },
  ];
  seedCheckBaseline(shared, items, (item) => item.id === 'wide' ? records : item.id === 'mixed' ? [bad, good] : [bad]);
  const asked: string[][] = [];
  const service = new StandInService((call) => {
    const rows = itemsIn(call);
    if (rows.length) asked.push(rows.map(({ tag }) => tag));
    const seen = [good, other].find(({ name }) => call.files.some((file) => file.name.endsWith(name)));
    return JSON.stringify({ items: seen ? rows.map(({ tag }) => ({
      id: tag, result: 'ok', where: [{ doc: seen.docId, page: 1, quote: seen === good ? 'Contract 1' : 'Contract 2' }],
    })) : [] });
  });
  const message = 'Could not read  pages\nInvalid format';
  const upload = service.upload.bind(service);
  let attempts = 0;
  service.upload = async (input) => {
    if (!input.name.endsWith(bad.name)) return upload(input);
    attempts++;
    throw Object.assign(new Error(message), { status: 415, provider: 'stand-in', model: 'standard' });
  };
  const { docs, keeper } = pc(root, 'office', service);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service, repo, installId: 'pc', width: 2,
    checklist: () => ({ broad: items, sector: [], product: [] }),
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect.soft(attempts).toBe(1);
    expect(asked.flat()).not.toContain('narrow');
    expect(asked.flat()).toContain('mixed');
    const checked = val(await ai.checklist('d1'));
    expect(checked).toHaveLength(3);
    for (const { why } of checked) expect(why).toContain(`stand-in (standard): ${message}`);
  } finally {
    await ai.close();
  }
});

it('resends surviving owners together when a chosen file vanishes before dispatch', async () => {
  const { docs, records, prepare } = listedChecklistRoom(['Shared.pdf', 'Named.pdf', 'Candidate.pdf', 'Other.pdf']);
  const [lost, named, candidate, incidental] = records.map(({ docId }) => docId);
  const items = ['named', 'candidate', 'all-lost', 'incidental-only'].map((id) => ({ id, text: id }));
  const planned = new Map(items.map((item, index) => [
    item.id, new Set([[lost, named], [lost, candidate], [lost], [incidental]][index]),
  ]));
  const { files, listing: prompt, preparation, got } = await prepare();
  const ledger: SourceLossLedger = new Map();
  const trace: (readonly string[])[] = [];
  const reason = 'Shared.pdf: The file is only on another PC.';
  const confirm: typeof docs.confirmPresent = async (_dealId, ids) => {
    trace.push(ids);
    return { present: ids.filter((id) => id !== lost), missing: ids.includes(lost) ? [{ docId: lost, reason }] : [] };
  };
  const calls: string[][] = [];
  await dispatchChecklistRows({
    items, planned, preparation, ledger, using: got,
    ask: async (rows, using) => {
      const sent = await confirmPrepared({ files, prompt, preparation }, confirm, () => {});
      expect(sent.prompt).not.toContain('Shared.pdf');
      expect(sent.files).toHaveLength(3);
      calls.push(rows.map(({ id }) => id), using.map(({ rec }) => rec.docId));
      return new Map();
    },
  });
  expect(calls).toEqual([['named', 'candidate', 'incidental-only'], [named, candidate, incidental]]);
  expect(trace).toEqual([[lost, named, candidate, incidental], [named, candidate, incidental]]);
  for (const row of items.slice(0, 3)) expect(uploadNotices(ledger, 'd1', planned.get(row.id)!)).toEqual([reason]);
  expect(uploadNotices(ledger, 'd1', planned.get('incidental-only')!)).toEqual([]);
  expect(preparation.excluded?.has(sourceKey('d1', lost))).toBeFalsy();
});

it('maps surviving cutoff rows back to their original positions', async () => {
  const { records, prepare } = listedChecklistRoom(['First.pdf', 'Second.pdf', 'Survivor.pdf']);
  const [first, second, survivor] = records.map(({ docId }) => docId);
  const items = ['complete', 'lost', 'cut', 'unasked'].map((id) => ({ id, text: id }));
  const planned = new Map(items.map((item) => [
    item.id, new Set(item.id === 'lost' ? [second] : [first, survivor]),
  ]));
  const { files, listing: prompt, preparation, got } = await prepare();
  const ledger: SourceLossLedger = new Map();
  const trace: (readonly string[])[] = [];
  const reason = 'Second.pdf: The pages could not be read.';
  const reply = { kind: 'none', need: 'Signed contract' } as const;
  const seen = await dispatchChecklistRows({
    items, planned, preparation, ledger, using: got,
    ask: async (rows) => {
      await confirmPrepared({ files, prompt, preparation }, async (_dealId, ids) => {
        trace.push(ids);
        const docId = ids.includes(first) ? first : ids.includes(second) ? second : undefined;
        return {
          present: ids.filter((id) => id !== docId),
          missing: docId ? [{ docId, reason: docId === second ? reason : 'First.pdf left the deal.' }] : [],
        };
      }, () => {});
      expect(rows.map(({ id }) => id)).toEqual(['complete', 'cut', 'unasked']);
      return Object.assign(new Map([['complete', reply]]), { cut: [rows[1]] });
    },
  });
  const part = collectHandfulPart(items, seen, () => {});
  expect([...part.got]).toEqual([[0, reply]]);
  expect(part.cut).toEqual([2]);
  expect(uploadNotices(ledger, 'd1', planned.get('lost')!)).toEqual([reason]);
  expect(trace).toEqual([[first, second, survivor], [second, survivor], [survivor]]);

  try {
    cutoff.stuckParts = 1;
    const result = await inParts(items, 3, async (rows) => collectHandfulPart(rows, seen, () => {}));
    expect(result.left).toEqual([2]);
    expect(result.unasked).toEqual([3]);
  } finally {
    cutoff.stuckParts = 3;
  }
});
