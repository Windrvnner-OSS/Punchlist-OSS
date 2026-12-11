// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as dispatch from '../../src/backend/checklistDispatch';
import { collectHandfulPart } from '../../src/backend/handfulParts';
import { ATTACHED } from '../../src/backend/roomPath';
import { withEvidenceDocs } from './evidenceDocsKit';
import { agentReads, checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { quotedPlace } from './ownReadsKit';

const cases = [
  'attachment', 'optional', 'cited', 'cited-cut', 'shared-loss', 'after-optional', 'unsent', 'empty',
] as const;

function expectPlacement(shared: Mem, kind: typeof cases[number], itemId: string, survivorId: string, reason: string) {
  const line = checkLines(shared).filter(({ item }) => item === itemId).at(-1);
  if (kind !== 'optional') {
    expect(line?.result).toBe('unsettled');
    expect(line?.where).toBeUndefined();
  } else {
    expect(line).toMatchObject({ result: 'ok', docs: [survivorId], where: [{ docId: survivorId }] });
    expect(line?.where).toHaveLength(1);
  }
  expect((line?.why ?? '').split(reason)).toHaveLength(2);
}

function departingRoom(records: ReturnType<typeof doc>[], departingId: string, lost: () => boolean, reason: string) {
  return withEvidenceDocs({
    records: () => records,
    attachedRoom: () => 'Attachments',
    wanted: async (_dealId: string, ids: string[]) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ name, docId }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    confirmPresent: async (_dealId: string, ids: readonly string[]) => {
      const missing = lost() && ids.includes(departingId) ? [{ docId: departingId, reason }] : [];
      return { present: ids.filter((id) => !missing.some(({ docId }) => docId === id)), missing };
    },
  });
}

function failPlacementUpload(check: ReturnType<typeof setup>, name: string, message: string) {
  const upload = check.svc.upload.bind(check.svc);
  check.svc.upload = async (input) => {
    if (input.name.endsWith(name) && check.agentCalls.length >= 2) {
      throw Object.assign(new Error(message), { status: 415, provider: 'stand-in', model: 'standard' });
    }
    return upload(input);
  };
}

function expectPlacementAsks(kind: typeof cases[number], asks: string[][], itemId: string, peers: string[]) {
  if (kind === 'unsent') {
    expect([...new Set(asks.flat())]).toEqual([itemId]);
    return;
  }
  expect(asks).toEqual(kind === 'cited-cut' ? [[itemId, ...peers], [peers[1]]] : [[itemId, ...peers]]);
}

function trackPlacementCuts() {
  const cuts: number[][] = [];
  const run = dispatch.dispatchChecklistRows;
  const spy = vi.spyOn(dispatch, 'dispatchChecklistRows').mockImplementation(async (input) => {
    const seen = await run(input);
    if (seen?.cut?.length) cuts.push(collectHandfulPart(input.items, seen, () => {}).cut ?? []);
    return seen;
  });
  return { cuts, restore: () => spy.mockRestore() };
}

function citeOnlySurvivor(reply: unknown, peerIds: readonly string[], survivorId: string) {
  const answer = reply as { items?: { id: string; where: unknown[] }[] };
  for (const row of answer.items ?? []) {
    if (peerIds.includes(row.id)) row.where = [quotedPlace(survivorId)];
  }
}

function placementAgentReply(
  check: ReturnType<typeof setup>, reply: unknown, prompt: string, kind: typeof cases[number],
  peerIds: string[], [survivor, departing]: ReturnType<typeof doc>[],
) {
  if (kind === 'cited-cut') citeOnlySurvivor(reply, peerIds, survivor.docId);
  if (kind === 'unsent' && reply && typeof reply === 'object' && 'items' in reply) {
    for (const [id, file] of check.svc.files) {
      if (file.name.endsWith(departing.name)) check.svc.files.delete(id);
    }
  }
  return kind === 'attachment' && prompt.includes('This is turn 1 of')
    ? { tool: 'read', docs: ['vdr/Agreement.pdf', 'Attachments/Amendment.pdf'] } : reply;
}

function expectIndependentCut(shared: Mem, peers: readonly { id: string }[], reason: string, cuts: number[][]) {
  expect(cuts).toEqual([[2]]);
  for (const { id } of peers) {
    const line = checkLines(shared).filter(({ item }) => item === id).at(-1);
    expect(line?.result).toBe('ok');
    expect(line?.why ?? '').not.toContain(reason);
  }
}

function setupPlacement(kind: typeof cases[number]) {
  const survivor = doc(1, 'Agreement.pdf');
  const departing = doc(2, 'Amendment.pdf', { folder: kind === 'attachment' ? ATTACHED : 'vdr' });
  const records = kind === 'empty' ? [departing] : [survivor, departing];
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  const citingPeer = { id: 'amendment', text: 'Confirm the amendment' };
  const peers = kind === 'cited-cut' ? [
    { id: 'signatures', text: 'Confirm the agreement signatures' },
    { id: 'date', text: 'Confirm the agreement date' },
  ] : kind === 'shared-loss' ? [citingPeer] : [];
  const asks: string[][] = [];
  const shared = new Mem();
  const uploadError = 'The pages could not  be read.';
  const reason = kind === 'unsent'
    ? `Amendment.pdf: stand-in (standard): ${uploadError}`
    : 'Amendment.pdf: The pages could not be read.';
  let lost = false;
  let postReplyChecks = 0;
  const docs = departingRoom(records, departing.docId,
    () => lost && (kind !== 'after-optional' || ++postReplyChecks > 1), reason);
  const usual = agentReads({ d1: records });
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    expect(call.model).toBe('standard');
    if (kind === 'unsent') expect(sentNames(call)).toEqual([survivor.name]);
    else if (!lost) expect(sentNames(call)).toEqual(records.map(({ name }) => name));
    asks.push(rows.map(({ tag }) => tag));
    if (kind === 'empty') {
      lost = true;
      return { items: rows.map(({ tag }) => ({ id: tag, result: 'more', need: 'Signed agreement' })) };
    }
    const results = rows.map(({ tag }, index) => {
      const where = [quotedPlace(survivor.docId)];
      if (tag === citingPeer.id || kind === 'unsent') where.push(quotedPlace(departing.docId));
      if (index === 0 && !lost && kind.startsWith('cited')) where.push(quotedPlace(departing.docId));
      return { id: tag, result: 'ok', where };
    });
    if (kind !== 'unsent') lost = true;
    if (kind === 'cited-cut' && asks.length === 1) return JSON.stringify({ items: results }).slice(0, -4);
    return { items: results };
  }, { d1: records }, {
    agent: (call) => {
      return placementAgentReply(check, usual(call), call.prompt, kind, peers.map(({ id }) => id), records);
    },
    docs, shared, width: 2, installId: 'pc',
    checklist: () => ({ broad: [item, ...peers], product: [], sector: [] }),
  });
  if (kind === 'unsent') failPlacementUpload(check, departing.name, uploadError);
  return { check, asks, shared, item, peers, citingPeer, survivor, reason };
}

it.each(cases)('settles Standard according to in-flight %s dependency', async (kind) => {
  const { check, asks, shared, item, peers, citingPeer, survivor, reason } = setupPlacement(kind);
  const trace = kind === 'cited-cut' ? trackPlacementCuts() : undefined;
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.agentCalls.length).toBeGreaterThan(0);
    expectPlacementAsks(kind, asks, item.id, peers.map(({ id }) => id));
    const outcome = kind === 'shared-loss' || kind === 'after-optional' ? 'optional' : kind;
    expectPlacement(shared, outcome, item.id, survivor.docId, reason);
    if (kind === 'shared-loss') expectPlacement(shared, kind, citingPeer.id, survivor.docId, reason);
    if (trace) expectIndependentCut(shared, peers, reason, trace.cuts);
  } finally {
    trace?.restore();
    await check.ai.close();
  }
});
