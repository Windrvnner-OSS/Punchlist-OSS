// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { keepLines, pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { deal, itemsIn, Mem, seedCheckBaseline, sentNames, setup } from './reviewKit';

vi.setConfig(processDeadlines('hookTimeout'));

it.each([false, true])('checks the surviving selection of a departed owner in the common packed call (all gone=%s)',
  async (allGone) => {
    const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Permit.pdf'], 3);
    const [agreement, amendment, permit] = records;
    keepLines(root, [...records, ...(allGone ? [agreement, amendment] : [amendment]).map((source) => {
      fs.unlinkSync(path.join(room, source.rel));
      return { v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: source.docId,
        left: { folder: room, rel: source.rel } };
    })]);
    const owner = { id: 'terms', text: 'Confirm the agreement terms' };
    const peer = { id: 'permit', text: 'Confirm the permit' };
    const shared = new Mem();
    seedCheckBaseline(shared, [owner, peer], (item) => item === owner ? [agreement, amendment] : [permit]);
    const check = setup((call) => ({ items: itemsIn(call).map(({ tag }) => ({
      id: tag, result: 'ok',
      where: [tag === owner.id ? { doc: agreement.docId, page: 1, quote: 'Contract 0' }
        : { doc: permit.docId, page: 1, quote: 'Contract 2' }],
    })) }), { d1: records }, {
      docs: pc(root, 'office').docs, shared, width: 2, installId: 'pc',
      checklist: () => ({ broad: [owner, peer], sector: [], product: [] }),
    });
    try {
      await deal(check.repo);
      val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
      const asks = check.calls.filter(({ model }) => model === 'standard').map((call) => ({
        owners: itemsIn(call).map(({ tag }) => tag), files: sentNames(call),
      }));
      expect(asks).toEqual([{
        owners: allGone ? [peer.id] : [owner.id, peer.id],
        files: allGone ? [permit.name] : [agreement.name, permit.name],
      }]);
      expect(check.agentCalls).toEqual([]);
      const [terms, permitResult] = val(await check.ai.checklist('d1'));
      expect(terms).toMatchObject({
        id: owner.id, result: allGone ? 'unsettled' : 'satisfied',
        ...(allGone ? { docs: [] } : { sources: [expect.objectContaining({ docId: agreement.docId })] }),
        why: allGone ? expect.stringContaining('Agreement.pdf left the deal. Amendment.pdf left the deal.')
          : 'Amendment.pdf left the deal.',
      });
      expect(permitResult).toMatchObject({
        id: peer.id, result: 'satisfied', sources: [expect.objectContaining({ docId: permit.docId })],
      });
      expect(permitResult.why).toBeUndefined();
    } finally {
      await check.ai.close();
    }
  });
