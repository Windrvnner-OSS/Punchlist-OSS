// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { correctionHeldSourceIds, dispatchChecklistRows } from '../../src/backend/checklistDispatch';
import {
  excludedSources, recordSelectedChecklistIds, recordUploadLoss, unreadSelectedChecklistLosses,
} from '../../src/backend/checklistLosses';
import type { Seen } from '../../src/backend/ownReads';
import { keyOf, prepareSources } from '../../src/backend/presentSources';
import { MemoryFailures } from '../adapters/failures';
import {
  agreement as arrival, checklistWriteEvents, license, permit, seedNamedWork, terms,
} from './checklistKnownLossKit';
import { wantedChecklistDocs } from './checklistSelectionKit';
import { quotedPlace } from './ownReadsKit';
import { checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';

const owner = { id: 'terms', text: 'Review terms' };
const peer = { id: 'permit', text: 'Review the permit' };
const agreement = { dealId: 'd1', rec: doc(1, 'Agreement.pdf') };
const amendment = { dealId: 'd1', rec: doc(2, 'Amendment.pdf') };
const reason = 'Amendment.pdf: the pages could not  be read';

async function correction(
  items: typeof owner[], mode: 'missing' | 'complete' | 'first' | 'peer-only' | 'not-requested' | 'upload' = 'missing',
) {
  const requested = mode === 'not-requested' ? [agreement] : [agreement, amendment];
  const using = mode === 'complete' ? requested : [agreement];
  const preparation = prepareSources(requested);
  const ledger = new Map();
  if (mode === 'upload') {
    recordUploadLoss(ledger, keyOf(amendment), { kind: 'upload', name: amendment.rec.name, reason: new Error(reason) });
    preparation.excluded = excludedSources(ledger, [keyOf(amendment)]);
  } else if (mode !== 'complete') {
    preparation.missing.set(keyOf(amendment), reason);
  }
  const planned = new Map([[owner.id, new Set(requested.map(({ rec }) => rec.docId))],
    [peer.id, new Set([agreement.rec.docId])]]);
  const ask = vi.fn(async (active: typeof owner[]) => Object.assign(
    new Map(active.map(({ id }): [string, Seen] => [id, { kind: 'ok', where: [] }])), { sent: using }));
  const input = {
    items, using, planned, preparation, ledger, ask,
    correction: mode === 'first' ? undefined : {
      requested, redo: new Map(items.filter(({ id }) => mode !== 'peer-only' || id === peer.id)
        .map(({ id }) => [id, {}])),
    },
    attempt: { holdBeforeAsk: false, onReplyLoss: 'withhold' as const, requiredPlaceIds: planned },
  };
  const result = await dispatchChecklistRows(input);
  return { ask, result, ledger };
}

it('holds only the correction owner with an unprepared requested prerequisite', async () => {
  const { ask, result } = await correction([owner, peer]);
  expect(ask.mock.calls.map(([items]) => items)).toEqual([[peer]]);
  expect(result?.get(owner.id)).toEqual({ kind: 'weak', away: true, why: reason, reason });
  expect(result?.readFor).toEqual(new Map([[peer.id, new Set([agreement.rec.docId])]]));
});

it('does not dispatch when every correction row is held', async () => {
  const { ask, result } = await correction([owner]);
  expect(ask).not.toHaveBeenCalled();
  expect(result?.get(owner.id)).toEqual({ kind: 'weak', away: true, why: reason, reason });
  expect(result?.readFor).toBeUndefined();
});

it('dispatches an ordinary correction when its requested prerequisites are prepared', async () => {
  const { ask, result } = await correction([owner], 'complete');
  expect(ask.mock.calls.map(([items]) => items)).toEqual([[owner]]);
  expect(result?.get(owner.id)?.kind).toBe('ok');
});

it.each(['first', 'peer-only', 'not-requested'] as const)('leaves admission alone for %s', async (mode) => {
  const { ask } = await correction([owner, peer], mode);
  expect(ask.mock.calls.map(([items]) => items)).toEqual([[owner, peer]]);
});

it('holds the redo with the exact classified upload failure', async () => {
  const { ask, result } = await correction([owner, peer], 'upload');
  expect(ask.mock.calls.map(([items]) => items)).toEqual([[peer]]);
  expect(result?.get(owner.id)).toMatchObject({ kind: 'weak', reason: `Amendment.pdf: ${reason}` });
});

const invalid = { id: terms.id, result: 'not a checklist verdict' };
const unusable = 'Its "result" has to be "ok", "finding" or "more".';
const unreadable = 'Agreement.pdf: The pages could not be read.';
const wantedOmission = "Agreement.pdf left this PC's copy or is not available here.";

function correctionWork(loss: 'omitted' | 'unreadable' | 'zero' | 'wide') {
  const named = loss === 'wide' ? doc(3, arrival.name) : arrival;
  const shared = new Mem();
  const records = [named, license];
  const ids = records.map(({ docId }) => docId);
  seedNamedWork(shared, ids, false, [named.docId], ids);
  const events = checklistWriteEvents(shared);
  const failures = new MemoryFailures();
  let replied = false;
  const healthy = { id: permit.id, result: 'ok', where: [quotedPlace(license.docId)] };
  const wanted = wantedChecklistDocs(records);
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (call.model !== 'standard' || !rows.length) return '{}';
    events.push(`ask ${rows.map(({ tag }) => tag)} ${sentNames(call)}`);
    if (loss === 'wide' && !sentNames(call).includes(named.name)) {
      return { items: rows.map(({ tag }) => ({ ...healthy, id: tag })) };
    }
    if (replied) return { items: rows.map(({ tag }) => ({ ...healthy, id: tag })) };
    replied = true;
    return { items: loss === 'zero' ? [healthy] : [invalid] };
  }, { d1: records }, {
    shared, local: new Mem(), width: loss === 'wide' ? 1 : 3, failures,
    checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
    wanted: async (id, ids) => {
      const files = await wanted(id, ids);
      if (!replied) return files;
      if (loss === 'omitted') return files.filter(({ docId }) => docId !== named.docId);
      return files.filter(({ docId }) => loss !== 'zero' || docId === named.docId).map((file) =>
        file.docId !== named.docId ? file : { ...file, confirm: async () => ({
          present: [], missing: [{ docId: file.docId, reason: unreadable }],
        }) });
    },
    agent: (call) => {
      if (!call.prompt.includes('This is turn 1 of')) {
        return { items: [{ id: terms.id, result: 'gap', need: 'Signed agreement' }] };
      }
      events.push('search terms');
      return { tool: 'find', query: 'signed agreement' };
    },
  });
  return { ...check, shared, events, failures };
}

it('keeps a healthy correction peer without crediting the held owner on an unclassified wanted omission', async () => {
  const check = correctionWork('omitted');
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events.filter((event) => event.startsWith('ask '))).toEqual([
      'ask terms,permit Agreement.pdf,Permit.pdf', 'ask permit Permit.pdf',
    ]);
    expect(check.agentCalls).toHaveLength(0);
    const lines = checkLines(check.shared);
    const held = lines.find(({ item }) => item === terms.id);
    expect(held).toMatchObject({ result: 'unsettled', why: wantedOmission });
    expect(held?.docs ?? []).toEqual([]);
    expect(lines.find(({ item }) => item === permit.id)).toMatchObject({ result: 'ok', docs: [license.docId] });
    const rows = await check.ai.callLog({ step: 'checkAll' });
    expect(rows).toContainEqual(expect.objectContaining({
      item: [terms.id, permit.id],
      replies: [JSON.stringify({ items: [invalid] })],
      errors: [expect.stringContaining(unusable)],
    }));
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ replies: [], errors: [] });
    expect(check.failures.lines).toContainEqual(expect.objectContaining({
      id: 'd1', cause: expect.stringContaining(unusable), reply: JSON.stringify(invalid),
    }));
  } finally {
    await check.ai.close();
  }
});

it.each([
  ['unreadable', 'searches once for a named arrival unreadable at correction admission'],
  ['zero', 'searches after a zero-upload correction without an empty request'],
] as const)('%s: %s', async (loss, _title) => {
  const check = correctionWork(loss);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events).toEqual([
      'ask terms,permit Agreement.pdf,Permit.pdf',
      ...(loss === 'unreadable' ? ['ask permit Permit.pdf'] : []),
      'write permit ok', 'search terms', 'write terms unsettled',
    ]);
    const lines = checkLines(check.shared);
    const held = lines.find(({ item }) => item === terms.id);
    expect(held).toMatchObject({ result: 'unsettled', why: unreadable });
    expect(held?.docs ?? []).toEqual([]);
    expect(lines.find(({ item }) => item === permit.id)).toMatchObject({ result: 'ok', docs: [license.docId] });
  } finally {
    await check.ai.close();
  }
});

it('routes a held width-one correction after a prior verified unit', async () => {
  const check = correctionWork('wide');
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events).toEqual([
      'ask terms Permit.pdf', 'ask terms Agreement.pdf', 'ask permit Permit.pdf',
      'write permit ok', 'search terms', 'write terms unsettled',
    ]);
    expect(checkLines(check.shared).find(({ item }) => item === terms.id)).toMatchObject({
      result: 'unsettled', docs: [license.docId], why: unreadable,
    });
  } finally {
    await check.ai.close();
  }
});

it('routes a confirmed correction loss only when selected, named, unread and not departed', async () => {
  const { ledger } = await correction([owner]);
  const { dealId, rec: { docId } } = amendment;
  const ids = [docId];
  const source = new Set(ids);
  recordSelectedChecklistIds(ledger, dealId, owner.id, ids);
  expect(correctionHeldSourceIds(ledger, dealId, owner.id)).toEqual(source);
  expect(unreadSelectedChecklistLosses(ledger, dealId, owner.id, ids)).toEqual(source);
  expect(unreadSelectedChecklistLosses(ledger, dealId, owner.id, [])).toEqual(new Set());
  expect(unreadSelectedChecklistLosses(ledger, dealId, owner.id, ids, source)).toEqual(new Set());
  expect(unreadSelectedChecklistLosses(ledger, dealId, owner.id, ids, undefined, source)).toEqual(new Set());
});

it.each(['unreadable', 'listed', 'prepared', 'outside-unit'] as const)(
  'checks a required blackline against clean drafts requested in this unit (%s)',
  async (clean) => {
    const blackline = {
      dealId: 'd1', rec: doc(3, 'Blackline.pdf'), file: 'blackline',
      requires: {
        docId: amendment.rec.docId, name: amendment.rec.name,
        dependent: 'Blackline.pdf', attach: clean !== 'listed',
      },
    };
    const base = { ...agreement, file: 'base' };
    const draft = clean === 'prepared' ? { ...amendment, file: 'clean' } : amendment;
    const requested = clean === 'outside-unit' ? [blackline, base] : [blackline, draft, base];
    const using = clean === 'prepared' ? requested : [blackline, base];
    const preparation = prepareSources(requested, '', [], undefined,
      clean === 'unreadable' ? new Map([[keyOf(amendment), reason]]) : undefined);
    const ask = vi.fn(async () => Object.assign(
      new Map<string, Seen>([[owner.id, { kind: 'ok', where: [] }]]), { sent: using }));
    const result = await dispatchChecklistRows({
      items: [owner], using, preparation, ask, ledger: new Map(),
      planned: new Map([[owner.id, new Set(requested.map(({ rec }) => rec.docId))]]),
      correction: { requested, redo: new Map([[owner.id, {}]]) },
      attempt: {
        holdBeforeAsk: false, onReplyLoss: 'withhold', requireOwnSurvivor: true,
        requiredPlaceIds: new Map([[owner.id, new Set([blackline.rec.docId])]]),
      },
    });
    const comparison = 'Comparison Blackline.pdf was not read because its clean draft Amendment.pdf is unavailable.';
    if (clean === 'prepared' || clean === 'outside-unit') {
      expect(ask).toHaveBeenCalledOnce();
      expect(result?.get(owner.id)?.kind).toBe('ok');
      return;
    }
    const why = clean === 'unreadable' ? `${comparison} ${reason}` : comparison;
    expect(ask).not.toHaveBeenCalled();
    expect(result?.get(owner.id)).toEqual({ kind: 'weak', away: true, why, reason: why });
    expect(result?.readFor).toBeUndefined();
  });
