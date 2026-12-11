// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import * as dispatch from '../../src/backend/checklistDispatch';
import { dispatchChecklistRows } from '../../src/backend/checklistDispatch';
import {
  excludedSources, recordLiveLoss, uploadNotices, type SourceLossLedger,
} from '../../src/backend/checklistLosses';
import { causeOf } from '../../src/backend/aiFailure';
import { optionalChecklistRead } from '../../src/backend/checklistReadPolicy';
import { checklistLossesForContext, checklistRun } from '../../src/backend/checklistRunState';
import { createListedSend } from '../../src/backend/listedSend';
import { modelDocumentListing } from '../../src/backend/modelDocumentListing';
import { modelSourceLoading } from '../../src/backend/modelSourceLoading';
import { confirmPrepared, prepareSources, SOURCE_GONE, sourceKey } from '../../src/backend/presentSources';
import { collectHandfulPart } from '../../src/backend/handfulParts';
import { inParts } from '../../src/backend/parts';
import { docHandle } from '../../src/backend/recordIds';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { Mem, memRepo } from '../adapters/memRepo';
import { pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { checkLines, deal, itemsIn, seedCheckBaseline } from './reviewKit';

vi.setConfig(processDeadlines('hookTimeout'));

const cutoff = vi.hoisted(() => ({ stuckParts: 3 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get stuckParts() { return cutoff.stuckParts; } };
  return { ...actual, control: { ...actual.control, limits } };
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
    .toMatchObject({ error: 'claude (standard): Could not read  pages\nInvalid format', tries: 1 });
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
    const { files, listing: prompt, preparation, got } = await prepare();
    const item = { id: 'terms', text: 'Review the terms' };
    return dispatchChecklistRows({
      items: [item], planned: new Map([[item.id, new Set(records.map(({ docId }) => docId))]]),
      preparation, ledger: losses, using: got, attempt: optionalChecklistRead.attempt,
      ask: async () => {
        const sent = await confirmPrepared({ files, prompt, preparation }, docs.confirmPresent, () => {});
        expect(sent.files).toHaveLength(1);
        expect(sent.prompt).toContain(agreement.name);
        expect(sent.prompt).not.toContain(comparison.name);
        return new Map([[item.id, { kind: 'none', need: 'Signed terms' }]]);
      },
    });
  });
  expect(checked?.has('terms')).toBe(true);
  expect(uploadNotices(losses, 'd1', new Set([comparison.docId]))).toEqual([
    `${comparison.name}: ${clean.name}: ${causeOf(error)}`,
  ]);
  expect(losses.has(sourceKey('d1', comparison.docId))).toBe(false);
  expect(error).toMatchObject({ provider: expect.any(String), model: 'standard', message });
  const [loss] = losses.get(sourceKey('d1', clean.docId)) ?? [];
  expect(loss?.kind === 'upload' && loss.reason).toBe(error);
  expect(docs.records('d1').find(({ docId }) => docId === clean.docId)?.failedSends)
    .toMatchObject({ error: `claude (standard): ${message}`, tries: 1 });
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
  expect(failed()).toMatchObject({ error: `claude (standard): ${message}`, tries: 1 });
  await checklistRun.run(run(), () => prepare());
  expect(refusals).toHaveLength(2);
  expect(failed()).toMatchObject({ error: `claude (standard): ${message}`, tries: 2 });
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
    items, planned, preparation, ledger, using: got, attempt: optionalChecklistRead.attempt,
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
    items, planned, preparation, ledger, using: got, attempt: optionalChecklistRead.attempt,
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
  expect([...part.got]).toEqual([
    [0, reply], [1, { kind: 'weak', away: true, why: reason, reason }],
  ]);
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

it('isolates a lost chosen key before asking an independent owner', async () => {
  const { records: [lost, surviving], prepare } = listedChecklistRoom();
  const { files, listing: prompt, preparation, got } = await prepare();
  const items = [{ id: 'lost', text: 'Lost' }, { id: 'surviving', text: 'Surviving' }];
  const planned = new Map([['lost', new Set([lost.docId])], ['surviving', new Set([surviving.docId])]]);
  const reason = 'Agreement.pdf left this deal.';
  const confirmed: string[][] = [];
  const seen = await dispatchChecklistRows({
    items, planned, preparation, using: got, attempt: optionalChecklistRead.attempt, ledger: new Map(),
    ask: async (rows) => {
      await confirmPrepared({ files, prompt, preparation }, async (_dealId, ids) => {
        confirmed.push([...ids]);
        return {
          present: [surviving.docId],
          missing: ids.includes(lost.docId) ? [{ docId: lost.docId, reason }] : [],
        };
      }, () => {});
      return new Map(rows.map(({ id }) => [id, { kind: 'none', need: 'Signed terms' }]));
    },
  });
  expect(confirmed).toEqual([[lost.docId, surviving.docId], [surviving.docId]]);
  expect(seen?.get('surviving')).toEqual({ kind: 'none', need: 'Signed terms' });
});

it('does not exclude a live-only source as an upload failure', () => {
  const ledger: SourceLossLedger = new Map();
  const key = sourceKey('d1', 'live');
  recordLiveLoss(ledger, key, 'Agreement.pdf left this deal.');
  const excluded = excludedSources(ledger, [key]);
  expect(excluded.has(key)).toBe(false);
  expect(excluded.get(key)).toBeUndefined();
  expect([...excluded.keys()]).toEqual([]);
});

it('records a recurring live loss once per exact reason', () => {
  const ledger: SourceLossLedger = new Map();
  const key = sourceKey('d1', 'live');
  recordLiveLoss(ledger, key, 'Agreement.pdf left this deal.');
  recordLiveLoss(ledger, key, 'Agreement.pdf left this deal.');
  recordLiveLoss(ledger, key, 'Agreement.pdf is unreadable.');
  expect(uploadNotices(ledger, 'd1', new Set(['live']))).toEqual([
    'Agreement.pdf left this deal.', 'Agreement.pdf is unreadable.',
  ]);
});

async function checklistRetryAfterLiveLoss(names: string[], carriedOnly = false, allLost = false) {
  const { root, records } = roomAtScale(names, names.length);
  const [lost, survivor] = records;
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the terms' };
  seedCheckBaseline(shared, [item], () => records);
  const reason = `${lost.name}: The pages could not  be read.\nCopy unavailable.`;
  const notices = [reason, ...(allLost ? ['Permit.pdf left this deal.'] : [])];
  const calls: boolean[] = [];
  let loseOnConfirm = false;
  const service = new StandInService((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    const sentLost = call.files.some(({ name }) => name.endsWith(lost.name));
    calls.push(sentLost);
    const cited = sentLost ? lost : survivor;
    return JSON.stringify({ items: rows.map(({ tag }) => ({
      id: tag, result: 'ok', where: [{ doc: cited.docId, page: 1, quote: sentLost ? 'Contract 0' : 'Contract 1' }],
    })) });
  });
  const upload = service.upload.bind(service);
  service.upload = async (input) => {
    const file = await upload(input);
    if (input.name.endsWith((carriedOnly ? survivor : lost).name)) loseOnConfirm = true;
    return file;
  };
  const { docs, keeper } = pc(root, 'office', service);
  const confirm = docs.confirmPresent;
  docs.confirmPresent = async (dealId, ids) => {
    const found = await confirm(dealId, ids);
    if (!loseOnConfirm || !ids.includes(lost.docId)) return found;
    loseOnConfirm = false;
    const missing = notices.map((reason, index) => ({ docId: records[index].docId, reason }));
    return { present: found.present.filter((id) => !missing.some(({ docId }) => docId === id)), missing };
  };
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service, repo, installId: 'pc', width: carriedOnly ? 1 : names.length,
    checklist: () => ({ broad: [item], sector: [], product: [] }), retry: { sleep: async () => {} },
  });
  const route = dispatch.dispatchChecklistRows;
  // Isolate ownership by an earlier citation from ownership by the current plan.
  const spy = carriedOnly ? vi.spyOn(dispatch, 'dispatchChecklistRows').mockImplementation((input) => {
    if (!input.using.some(({ rec }) => rec.docId === survivor.docId)) return route(input);
    return route({ ...input, planned: new Map([[item.id, new Set([survivor.docId])]]) });
  }) : undefined;
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    const line = checkLines(shared).filter(({ item: id }) => id === item.id).at(-1);
    return { calls, reason, line, survivor, notices };
  } finally {
    spy?.mockRestore();
    await ai.close();
  }
}

it('rebuilds the actual check on the surviving selection and stores the exact live notice', async () => {
  const { calls, reason, line, survivor } = await checklistRetryAfterLiveLoss(['Agreement.pdf', 'Permit.pdf']);
  expect(calls).toEqual([false]);
  expect(line).toMatchObject({ result: 'ok', docs: [survivor.docId], why: expect.stringContaining(reason) });
});

it('logs a live loss owned by a carried-only citation in a later check batch', async () => {
  const { calls, reason, line } = await checklistRetryAfterLiveLoss(['Agreement.pdf', 'Permit.pdf'], true);
  expect(calls).toEqual([true, false]);
  expect(line.why).toBe(reason);
});

it('stores a visibly unsettled row with the exact reason when its entire check selection is lost', async () => {
  const { calls, reason, line } = await checklistRetryAfterLiveLoss(['Agreement.pdf']);
  expect(calls).toEqual([]);
  expect(line).toMatchObject({ result: 'unsettled', docs: [], why: reason });
});

it('rejects detached ledger access without caching it in place of the real ledger', () => {
  const getLosses = checklistLossesForContext();
  expect(getLosses).toThrow('Checklist source losses require an active run ledger.');
  const losses: SourceLossLedger = new Map();
  expect(checklistRun.run({ losses, keep: () => {} }, getLosses)).toBe(losses);
  expect(getLosses()).toBe(losses);
});

it('does not confirm a previously lost key in one deal when the same record survives in another', async () => {
  const departed = { dealId: 'd1', rec: { docId: 'duplicate' }, file: 'lost-file' };
  const inOtherDeal = { ...departed, dealId: 'd2', file: 'other-file' };
  const preparation = prepareSources([departed, inOtherDeal]);
  const key = sourceKey(departed.dealId, departed.rec.docId);
  preparation.checklistMissing = new Map([[key, 'Agreement.pdf left this deal.']]);
  const confirmed: string[] = [];
  const result = await confirmPrepared(
    { files: [departed.file, inOtherDeal.file], preparation, prompt: 'Check both deals' },
    async (dealId, ids) => {
      confirmed.push(dealId);
      return { present: [...ids], missing: [] };
    }, () => {},
  );
  expect(confirmed).toEqual(['d2']);
  expect(result.files).toEqual([inOtherDeal.file]);
});

it('does not assign unrelated live losses when no files survive the grouped dispatch', async () => {
  const { records: [lost, other], prepare } = listedChecklistRoom();
  const { files, listing: prompt, preparation, got } = await prepare();
  const items = [{ id: 'owner', text: 'Own evidence' }, { id: 'unrelated', text: 'Different evidence' }];
  const planned = new Map([['owner', new Set([lost.docId])]]);
  const reason = 'Agreement.pdf left this deal.';
  const ledger: SourceLossLedger = new Map();
  const seen = await dispatchChecklistRows({
    items, planned, preparation, using: got, attempt: optionalChecklistRead.attempt, ledger,
    ask: async () => {
      await confirmPrepared({ files, prompt, preparation }, async () => ({
        present: [],
        missing: [{ docId: lost.docId, reason }, { docId: other.docId, reason: 'Permit.pdf left this deal.' }],
      }), () => {});
      throw new Error('The check must not proceed without evidence.');
    },
  });
  expect(seen?.get('owner')).toMatchObject({ kind: 'weak', reason });
  expect(seen?.has('unrelated')).toBe(false);
  expect([...ledger.keys()]).toEqual([sourceKey('d1', lost.docId)]);
});

it('stores each exact live reason once when all selected files are lost together', async () => {
  const { calls, notices, line } = await checklistRetryAfterLiveLoss(['Agreement.pdf', 'Permit.pdf'], false, true);
  expect(calls).toEqual([]);
  expect(line).toMatchObject({ result: 'unsettled', why: notices.join(' ') });
});

it('propagates the original source error when there is no new loss to retry around', async () => {
  const { records: [record], prepare } = listedChecklistRoom();
  const { preparation, got } = await prepare();
  const item = { id: 'terms', text: 'Confirm the terms' };
  const error = Object.assign(new Error('Exact  detail\nfrom the source check'), {
    code: SOURCE_GONE, provider: 'stand-in', model: 'standard',
  });
  await expect(dispatchChecklistRows({
    items: [item], planned: new Map([[item.id, new Set([record.docId])]]),
    preparation, using: got, attempt: optionalChecklistRead.attempt, ledger: new Map(),
    ask: async () => { throw error; },
  })).rejects.toBe(error);
});
