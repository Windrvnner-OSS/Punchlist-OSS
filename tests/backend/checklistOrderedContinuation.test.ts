// @vitest-environment node
import { expect, it, vi } from 'vitest';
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

function orderedPlacement(width: number, stage: 'carry' | 'acceptance' | 'reply', split = true) {
  const records = ['Agreement.pdf', 'Permit.pdf', 'Schedule.pdf'].map((name, index) => doc(index, name));
  const [a, b, c] = records;
  if (stage === 'reply') a.folder = ATTACHED;
  const shared = new Mem();
  const usual = agentReads({ d1: records });
  let leadingAsked = false;
  let leadChecks = 0;
  let suffixAsked = false;
  const docs = orderedRoom(records, (id) => {
    if (id !== a.docId || !leadingAsked) return;
    if (stage === 'reply') return leadLoss;
    if (++leadChecks > 1 && (stage === 'carry' || suffixAsked)) return leadLoss;
  });
  const asks: string[][] = [];
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    const names = sentNames(call);
    if (split && names.length === 3) throw tooLong('These files do not fit together.', 400);
    asks.push(rows.map(({ tag }) => tag));
    if (names.includes(a.name)) leadingAsked = true;
    if (!names.includes(a.name) && names.includes(c.name)) suffixAsked = true;
    const cited = suffixAsked ? c : b;
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(cited.docId)] })) };
  }, { d1: records }, {
    agent: (call) => {
      if (width === 2) return widePlacementAgent(call.prompt, records, stage === 'reply');
      const reply = usual(call) as { items?: { id: string; where: unknown[] }[] };
      for (const row of reply.items ?? []) {
        if (row.id === peer.id) row.where = [quotedPlace(b.docId), quotedPlace(c.docId)];
      }
      return reply;
    },
    docs, shared, width, installId: 'pc',
    checklist: () => ({ broad: [owner, peer], product: [], sector: [] }),
  });
  return { ...check, asks, shared, records };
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

it('does not let a wide place suffix mask reply loss', async () => {
  const check = orderedPlacement(2, 'reply', false);
  const [lead, survivor, suffix] = check.records;
  const sends: { current: string[]; carried: string[] }[] = [];
  const send = dispatch.dispatchChecklistRows;
  const trace = vi.spyOn(dispatch, 'dispatchChecklistRows').mockImplementation((input) => {
    if (input.items.some(({ id }) => id === owner.id)) {
      sends.push({
        current: input.using.map(({ rec }) => rec.docId),
        carried: (input.carried?.get(owner.id) ?? []).map(({ rec }) => rec.docId),
      });
    }
    return send(input);
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(sends).toEqual([
      { current: [lead.docId, survivor.docId], carried: [] },
      { current: [suffix.docId], carried: [] },
    ]);
    const lines = checkLines(check.shared);
    const lost = lines.filter(({ item }) => item === owner.id).at(-1);
    expect(lost).toMatchObject({ result: 'unsettled', why: leadLoss });
    expect(lost?.docs).not.toContain(lead.docId);
    expect(lines.filter(({ item }) => item === peer.id).at(-1)?.result).toBe('ok');
  } finally {
    trace.mockRestore();
    await check.ai.close();
  }
});
