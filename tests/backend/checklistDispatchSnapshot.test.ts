// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import * as dispatch from '../../src/backend/checklistDispatch';
import { confirmPrepared, keyOf, prepareSources } from '../../src/backend/presentSources';
import { excludedSources, type SourceLossLedger } from '../../src/backend/checklistLosses';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { Mem, memRepo } from '../adapters/memRepo';
import { pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { checkLines, deal, doc, isFixAsk, itemsIn, seedCheckBaseline } from './reviewKit';

vi.setConfig(processDeadlines('hookTimeout'));

it('keeps the evidence snapshot through JSON repair', async () => {
  const { root, records } = roomAtScale(['Amendment.pdf', 'Agreement.pdf'], 2);
  const [lost, survivor] = records;
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  const shared = new Mem();
  seedCheckBaseline(shared, [item], () => records);
  let phase = 'evidence';
  const afterRepair: (readonly string[])[] = [];
  const service = new StandInService((call) => {
    if (isFixAsk(call)) {
      expect(call.files).toEqual([]);
      phase = 'returned';
      return JSON.stringify({ items: [{
        id: item.id, result: 'ok', where: [{ doc: survivor.docId, page: 1, quote: 'Contract 1' }],
      }] });
    }
    if (!itemsIn(call).length) return '{}';
    expect(call.files.map(({ name }) => name)).toEqual(expect.arrayContaining(
      records.map(({ name }) => expect.stringContaining(name)),
    ));
    phase = 'repair';
    return 'The agreement supports the item.';
  });
  const { docs, keeper } = pc(root, 'office', service);
  const confirm = docs.confirmPresent;
  docs.confirmPresent = async (dealId, ids) => {
    const found = await confirm(dealId, ids);
    if (phase === 'returned') afterRepair.push([...ids]);
    if (phase === 'evidence' || !ids.includes(lost.docId)) return found;
    return {
      present: found.present.filter((id) => id !== lost.docId),
      missing: [{ docId: lost.docId, reason: 'Amendment.pdf left the deal.' }],
    };
  };
  // Isolate repair from the chosen-source pre-dispatch resend, leaving legacy reply handling intact.
  const route = dispatch.dispatchChecklistRows;
  const spy = vi.spyOn(dispatch, 'dispatchChecklistRows').mockImplementation((input) =>
    route({ ...input, planned: new Map([[item.id, new Set([survivor.docId])]]) }));
  const repo = memRepo();
  const ai = nodeAi({
    docs: { ...docs, describe: undefined }, keeper, shared, service, repo, installId: 'pc', width: 2,
    checklist: () => ({ broad: [item], sector: [], product: [] }),
  });
  try {
    await deal(repo);
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect(phase).toBe('returned');
    expect(afterRepair.filter((ids) => ids.includes(lost.docId))).toEqual([
      [lost.docId, survivor.docId], [lost.docId, survivor.docId],
    ]);
    expect(checkLines(shared).filter(({ item: id }) => id === item.id).at(-1)?.docs).not.toContain(lost.docId);
  } finally {
    spy.mockRestore();
    await ai.close();
  }
});

it('omits an excluded prerequisite and its unshown comparison from current and carry', async () => {
  const [clean, comparison, survivor] = ['Clean.pdf', 'Blackline.pdf', 'Permit.pdf'].map((name, index) => ({
    dealId: 'd1', rec: doc(index, name), file: name, listing: name,
  }));
  const sources = [clean, comparison, survivor];
  const ledger: SourceLossLedger = new Map([[keyOf(clean), [
    { kind: 'upload', name: clean.rec.name, reason: new Error('Unsupported format') },
  ]]]);
  const preparation = prepareSources([
    clean, { ...comparison, requires: {
      docId: clean.rec.docId, name: clean.rec.name, dependent: comparison.rec.name, attach: true,
    } }, survivor,
  ], sources.map(({ listing }) => listing).join('\n'), [], excludedSources(ledger, [keyOf(clean)]));
  const request = await confirmPrepared({
    preparation, prompt: preparation.listing, files: sources.map(({ file }) => file),
  }, undefined, () => {});
  expect(request.files).toEqual([survivor.file]);
  const snapshot = dispatch.checklistDispatchSnapshot(
    [{ id: 'terms' }], sources, new Map([['terms', sources]]), preparation,
  );
  expect(snapshot.current).toEqual([survivor]);
  expect(snapshot.carried.get('terms')).toEqual([survivor]);
  expect(snapshot.dispatchedKeys).toEqual(new Set([keyOf(survivor)]));
});
