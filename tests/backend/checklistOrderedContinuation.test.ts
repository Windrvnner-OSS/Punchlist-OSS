// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as footprintModule from '../../src/backend/checklistLiveFootprint';
import * as settlement from '../../src/backend/checklistSettlement';
import * as evidence from '../../src/backend/checklistEvidence';
import * as dispatch from '../../src/backend/checklistDispatch';
import { tooLong } from '../../src/backend/limits';
import { withEvidenceDocs } from './evidenceDocsKit';
import { agentReads, checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { ATTACHED } from '../../src/backend/roomPath';
import { readOwnGroup, type Seen } from '../../src/backend/ownReads';
import { items } from './arrivalEvidenceKit';
import { nineSources, quotedPlace } from './ownReadsKit';

it('keeps the read and its verdict when completeness is disabled', async () => {
  const [item] = items;
  const docs = nineSources.slice(0, 2);
  const chosen = new Map([[item.id, docs]]);
  const credit = new Set([docs[1].docId]);
  const readFor = new Map<string, Set<string>>();
  const reply: Seen = { kind: 'none', need: 'The signed schedule' };
  const seen = await readOwnGroup({ items: [item], docs }, chosen, readFor, async () => {
    readFor.set(item.id, credit);
    return new Map([[item.id, reply]]);
  }, false);
  expect(seen.get(item.id)).toEqual(reply);
  expect(readFor.get(item.id)).toEqual(credit);
});

it('continues chosen splits without a pre-ask hold', async () => {
  const records = ['Agreement.pdf', 'Schedule.pdf', 'Permit.pdf'].map((name, index) => doc(index, name));
  const [a, c, b] = records;
  const item = { id: 'terms', text: 'Confirm the terms' };
  const reason = 'Schedule.pdf left the deal.';
  const attemptedUnits: string[][] = [];
  const shared = new Mem();
  let placed = false;
  const docs = orderedRoom(records, (id) => placed && id === c.docId ? reason : undefined);
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    const names = sentNames(call);
    attemptedUnits.push(names);
    if (names.length > 1) throw tooLong('These files do not fit together.', 400);
    const rec = names[0] === a.name ? a : b;
    return { items: [{ id: item.id, result: 'ok', where: [quotedPlace(rec.docId)] }] };
  }, { d1: records }, {
    docs, shared, width: records.length, installId: 'pc',
    checklist: () => ({ broad: [item], product: [], sector: [] }),
  });
  const send = dispatch.dispatchChecklistRows;
  const live = vi.spyOn(dispatch, 'dispatchChecklistRows').mockImplementation((input) => {
    placed = true;
    return send(input);
  });
  const carried: (Seen | undefined)[] = [];
  const carrySources = evidence.carryChecklistSources;
  const carry = vi.spyOn(evidence, 'carryChecklistSources').mockImplementation((...args) => {
    carried.push(args[1]?.get(item.id));
    return carrySources(...args);
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(attemptedUnits).toEqual([[a.name, b.name], [a.name], [b.name]]);
    expect(carried[2]).toMatchObject({
      kind: 'ok', where: [{ docId: a.docId }],
    });
    expect(checkLines(shared).filter(({ item: id }) => id === item.id).at(-1)?.docs).toEqual([a.docId, b.docId]);
  } finally {
    carry.mockRestore();
    live.mockRestore();
    await check.ai.close();
  }
});

function orderedRoom(records: ReturnType<typeof doc>[], loss: (id: string) => string | undefined) {
  return withEvidenceDocs({
    records: () => records,
    attachedRoom: () => 'Attachments',
    wanted: async (_dealId: string, ids: string[]) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ name, docId }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    confirmPresent: async (_dealId: string, ids: readonly string[]) => {
      const missing = ids.flatMap((docId) => {
        const reason = loss(docId);
        return reason ? [{ docId, reason }] : [];
      });
      return { present: ids.filter((id) => !missing.some(({ docId }) => docId === id)), missing };
    },
  });
}

const owner = { id: 'owner', text: 'Confirm the agreement terms' };
const peer = { id: 'peer', text: 'Confirm the permit terms' };
const leadLoss = 'Agreement.pdf left the deal.';

type LossStage = 'carry' | 'acceptance' | 'reply' | 'healthy' | 'pre-ask' | 'suffix-reply' | 'peer-write';

function lossAtStage(
  stage: LossStage, state: { leadingAsked: boolean; beforeAsk: boolean; leadChecks: number; suffixAsked: boolean },
) {
  if (state.beforeAsk) return leadLoss;
  if (!state.leadingAsked || stage === 'healthy' || stage === 'peer-write') return;
  if (stage === 'reply') return leadLoss;
  if (stage === 'suffix-reply') return state.suffixAsked ? leadLoss : undefined;
  if (++state.leadChecks > 1 && (stage === 'carry' || state.suffixAsked)) return leadLoss;
}

function refusesCombinedPlacement(width: number, names: string[], lead: string) {
  return names.length === 3 || (width === 2 && names.length === 2 && names.includes(lead));
}

function orderedPlacement(width: number, stage: LossStage, split = true) {
  const records = ['Agreement.pdf', 'Permit.pdf', 'Schedule.pdf'].map((name, index) => doc(index, name));
  const [a, b, c] = records;
  const attached = stage === 'reply' || stage === 'pre-ask';
  if (attached) a.folder = ATTACHED;
  const shared = new Mem();
  const usual = agentReads({ d1: records });
  const state = { leadingAsked: false, beforeAsk: false, leadChecks: 0, suffixAsked: false };
  const docs = orderedRoom(records, (id) => id === a.docId ? lossAtStage(stage, state) : undefined);
  const asks: string[][] = [];
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    const names = sentNames(call);
    if (split && refusesCombinedPlacement(width, names, a.name)) {
      throw tooLong('These files do not fit together.', 400);
    }
    asks.push(rows.map(({ tag }) => tag));
    if (names.includes(a.name)) state.leadingAsked = true;
    else if (names.includes(c.name)) state.suffixAsked = true;
    const cited = names.includes(c.name) ? c : names.includes(b.name) ? b : a;
    return { items: rows.map(({ tag }) => {
      const source = stage === 'suffix-reply' && !state.suffixAsked && tag === owner.id ? a : cited;
      return { id: tag, result: 'ok', where: [quotedPlace(source.docId)] };
    }) };
  }, { d1: records }, {
    agent: (call) => {
      if (width === 2) return widePlacementAgent(call.prompt, records, attached);
      const reply = usual(call) as { items?: { id: string; where: unknown[] }[] };
      for (const row of reply.items ?? []) {
        if (row.id === peer.id) row.where = [quotedPlace(b.docId), quotedPlace(c.docId)];
      }
      return reply;
    },
    docs, shared, width, installId: 'pc',
    checklist: () => ({ broad: stage === 'peer-write' ? [peer, owner] : [owner, peer], product: [], sector: [] }),
  });
  const loseLeadBeforeAsk = () => { state.beforeAsk = true; };
  return { ...check, asks, shared, records, loseLeadBeforeAsk };
}

it('does not carry an uncited owned source lost between units', async () => {
  const check = orderedPlacement(3, 'carry');
  const [lead, survivor, suffix] = check.records;
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.asks).toEqual([[owner.id, peer.id], [peer.id]]);
    const lines = checkLines(check.shared);
    const lost = lines.filter(({ item }) => item === owner.id).at(-1);
    expect(lost).toMatchObject({ result: 'unsettled', why: leadLoss });
    expect(lost?.docs).not.toContain(lead.docId);
    expect(lines.filter(({ item }) => item === peer.id).at(-1)).toMatchObject({
      result: 'ok', docs: [survivor.docId, suffix.docId],
      where: [{ docId: survivor.docId }, { docId: suffix.docId }],
    });
  } finally {
    await check.ai.close();
  }
});

it('rechecks the uncited read at acceptance', async () => {
  const check = orderedPlacement(3, 'acceptance');
  const [lead, survivor, suffix] = check.records;
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.asks).toEqual([[owner.id, peer.id], [owner.id, peer.id]]);
    const lines = checkLines(check.shared);
    const lost = lines.filter(({ item }) => item === owner.id).at(-1);
    expect(lost).toMatchObject({ result: 'unsettled', why: leadLoss });
    expect(lost?.docs).not.toContain(lead.docId);
    expect(lost?.where).toBeUndefined();
    expect(lines.filter(({ item }) => item === peer.id).at(-1)).toMatchObject({
      result: 'ok', docs: [survivor.docId, suffix.docId],
    });
  } finally {
    await check.ai.close();
  }
});

function widePlacementAgent(prompt: string, [lead, survivor, suffix]: ReturnType<typeof doc>[], attached: boolean) {
  if (prompt.includes('This is turn 1 of')) {
    const folder = attached ? 'Attachments' : 'vdr';
    return { tool: 'read', docs: [`${folder}/${lead.name}`, `vdr/${survivor.name}`] };
  }
  if (prompt.includes('This is turn 2 of')) return { tool: 'read', docs: [`vdr/${suffix.name}`] };
  return { items: [
    { id: owner.id, result: 'ok', where: [lead, survivor, suffix].map(({ docId }) => quotedPlace(docId)) },
    { id: peer.id, result: 'ok', where: [survivor, suffix].map(({ docId }) => quotedPlace(docId)) },
  ] };
}

function trackWidePlacement(beforeOwnerAsk?: () => void) {
  const sends: { current: string[]; carried: string[] }[] = [];
  const send = dispatch.dispatchChecklistRows;
  const trace = vi.spyOn(dispatch, 'dispatchChecklistRows').mockImplementation((input) => {
    if (input.items.some(({ id }) => id === owner.id)) {
      beforeOwnerAsk?.();
      sends.push({
        current: input.using.map(({ rec }) => rec.docId),
        carried: (input.carried?.get(owner.id) ?? []).map(({ rec }) => rec.docId),
      });
    }
    return send(input);
  });
  return { sends, restore: () => trace.mockRestore() };
}

it('does not let a wide place suffix mask reply loss', async () => {
  const check = orderedPlacement(2, 'reply', false);
  const [lead, survivor] = check.records;
  const trace = trackWidePlacement();
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(trace.sends).toEqual([
      { current: [lead.docId, survivor.docId], carried: [] },
    ]);
    expect(check.asks).toEqual([[owner.id], [peer.id]]);
    const lines = checkLines(check.shared);
    const lost = lines.filter(({ item }) => item === owner.id).at(-1);
    expect(lost).toMatchObject({ result: 'unsettled', why: leadLoss });
    expect(lost?.docs).not.toContain(lead.docId);
    expect(lines.filter(({ item }) => item === peer.id).at(-1)?.result).toBe('ok');
  } finally {
    trace.restore();
    await check.ai.close();
  }
});

it('continues wide place after a refused first chunk', async () => {
  const check = orderedPlacement(2, 'healthy');
  const [lead, survivor, suffix] = check.records;
  const trace = trackWidePlacement();
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(trace.sends).toEqual([
      { current: [lead.docId, survivor.docId], carried: [] },
      { current: [lead.docId], carried: [] },
      { current: [survivor.docId], carried: [lead.docId] },
      { current: [suffix.docId], carried: [lead.docId, survivor.docId] },
    ]);
    expect(checkLines(check.shared).filter(({ item }) => item === owner.id).at(-1)).toMatchObject({
      result: 'ok', docs: [lead.docId, survivor.docId, suffix.docId],
    });
  } finally {
    trace.restore();
    await check.ai.close();
  }
});

it('keeps a wide verdict when a required file is lost before the ask', async () => {
  const check = orderedPlacement(2, 'pre-ask', false);
  const [, survivor, suffix] = check.records;
  const trace = trackWidePlacement(check.loseLeadBeforeAsk);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.calls.filter((call) => itemsIn(call).some(({ tag }) => tag === owner.id)).map(sentNames))
      .toEqual([[survivor.name], [suffix.name]]);
    expect(checkLines(check.shared).filter(({ item }) => item === owner.id).at(-1)).toMatchObject({
      result: 'ok', docs: [survivor.docId, suffix.docId], why: leadLoss,
    });
  } finally {
    trace.restore();
    await check.ai.close();
  }
});

it('removes carried read credit when the suffix reply withholds the row', async () => {
  const check = orderedPlacement(3, 'suffix-reply');
  const [lead] = check.records;
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.asks).toEqual([[owner.id, peer.id], [owner.id, peer.id]]);
    const line = checkLines(check.shared).filter(({ item }) => item === owner.id).at(-1);
    expect(line).toMatchObject({ result: 'unsettled', why: leadLoss });
    expect(line?.docs).not.toContain(lead.docId);
    expect(checkLines(check.shared).filter(({ item }) => item === peer.id).at(-1)?.result).toBe('ok');
  } finally {
    await check.ai.close();
  }
});

it('rechecks a later row after writing an independent peer', async () => {
  const check = orderedPlacement(3, 'peer-write');
  const append = check.shared.append.bind(check.shared);
  check.shared.append = (name, text) => {
    append(name, text);
    if (name.startsWith('checks-') && text.includes('"item":"peer"')) check.loseLeadBeforeAsk();
  };
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    const lines = checkLines(check.shared);
    expect(lines.filter(({ item }) => item === peer.id).at(-1)?.result).toBe('ok');
    expect(lines.filter(({ item }) => item === owner.id).at(-1)).toMatchObject({
      result: 'unsettled', why: leadLoss,
    });
  } finally {
    await check.ai.close();
  }
});

it('does not carry a wide placement verdict after a selected file is lost between chunks', async () => {
  const check = orderedPlacement(2, 'carry', false);
  const [lead, survivor] = check.records;
  const trace = trackWidePlacement();
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(trace.sends).toEqual([{ current: [lead.docId, survivor.docId], carried: [] }]);
    const lines = checkLines(check.shared);
    expect(lines.filter(({ item }) => item === owner.id).at(-1)).toMatchObject({
      result: 'unsettled', why: leadLoss,
    });
    expect(lines.filter(({ item }) => item === peer.id).at(-1)?.result).toBe('ok');
  } finally {
    trace.restore();
    await check.ai.close();
  }
});

it('does not treat a previous selection as a dependency of fresh placement', async () => {
  const check = orderedPlacement(3, 'peer-write', false);
  const [lead, , suffix] = check.records;
  const create = footprintModule.checklistLiveFootprint;
  let footprint: ReturnType<typeof create>;
  const capture = vi.spyOn(footprintModule, 'checklistLiveFootprint').mockImplementation((sources) => {
    footprint = create(sources);
    return footprint;
  });
  const makePlace = settlement.makePlaceChecklistBatch;
  const placement = vi.spyOn(settlement, 'makePlaceChecklistBatch').mockImplementation((deps) => {
    const place = makePlace(deps);
    return async (rows, out) => {
      const earlier: Seen = { kind: 'none', need: 'Signed terms' };
      await footprint.carry(new Map([[owner.id, earlier]]), new Map([[owner.id, new Set([lead.docId])]]), rows);
      await place(rows, out);
    };
  });
  const append = check.shared.append.bind(check.shared);
  check.shared.append = (name, text) => {
    append(name, text);
    if (name.startsWith('checks-') && text.includes('"item":"peer"')) check.loseLeadBeforeAsk();
  };
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(checkLines(check.shared).filter(({ item }) => item === owner.id).at(-1)).toMatchObject({
      result: 'ok', where: [{ docId: suffix.docId }], why: leadLoss,
    });
  } finally {
    placement.mockRestore();
    capture.mockRestore();
    await check.ai.close();
  }
});
