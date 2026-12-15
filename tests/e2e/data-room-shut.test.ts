// @vitest-environment node
// A folder in the data room that this person may not open: nothing in it leaves the deal, and only the items whose own documents are in it wait, naming the folder. The real backend on real folders, one PC, at deal
// scale; only the model is a stand-in. The tests run with every right, so the folder is closed by making the calls fail.
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { describe, it, expect, vi } from 'vitest';
import { expectOk } from '../expectOk';
import { pcApp, newDeal } from './kit';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { render } from '../../src/cli/output';
import { N_ITEMS, N_DOCS, LIST, model, room, val, recs, saidLeft, close } from './awayKit';

describe('a folder in the data room that this person may not open', () => {
  it('a check holds back only the items whose own documents are in it, naming the folder; once it opens they are checked', async () => {
    const { root, vdr } = room(); const A = await pcApp(root, 'Office', { service: model(), checklist: LIST });
    const dealId = await newDeal(A, 'Proseware', vdr, processTimeout);
    let open = () => {};
    try {
      open = close();
      const result = await CheckEverything.run(A.store, { dealId, deep: true });
      await A.backend.idle();
      const rows = val(await A.backend.ai.checklist!(dealId)); const waiting = rows.filter((x) => x.result === 'unsettled');
      // the agreements in Legal D are numbers 3, 15, 27 and on; each item names one agreement (b3 too: its own documents take in Agreement 3).
      // The folders are lettered, not numbered: a folder "10 Legal" would answer to agreement number 10 too. Before the fix every item that
      // shared a batch with one of them waited too (90 of the 2,000).
      expect(waiting.map((x) => x.id)).toEqual(['b3', 'b15', 'b27', 'b39', 'b51', 'b63', 'b75', 'b87', 'b99', 'b111']);
      for (const x of waiting) expect(x.why).toBe('The folder Legal D could not be opened on this PC.');
      expect(result).toMatchObject({
        ok: false,
        error: { reason: 'incomplete', unchecked: { items: waiting.length } },
      });
      if (result.ok) throw new Error('Expected an incomplete check failure');
      expect(render('check', null, result, 'json').code).toBe(1);
      expect(rows.filter((x) => x.result === 'satisfied').length).toBe(N_ITEMS - waiting.length);
      expect(recs(A, dealId).length).toBe(N_DOCS); expect(saidLeft(A)).toBe(false);
    } finally { open(); }
    // it opens: "Check the N left out" checks them
    const r2 = val(await A.backend.ai.checkAll!({ dealId, only: 'left' })); await A.backend.idle();
    expect(r2.unchecked).toEqual({ items: 0, findings: 0 }); expect(val(await A.backend.ai.checklist!(dealId)).every((x) => x.result === 'satisfied')).toBe(true);
    await A.backend.close();
  }, processTimeout);

  it('a recheck of the items a shut folder holds back fails the same way, then succeeds once it opens', async () => {
    const { root, vdr } = room();
    const A = await pcApp(root, 'Office', { service: model(), checklist: LIST });
    const dealId = await newDeal(A, 'Proseware', vdr, processTimeout);
    let open = () => {};
    try {
      open = close();
      await CheckEverything.run(A.store, { dealId, deep: true });
      await A.backend.idle();
      const rows = val(await A.backend.ai.checklist!(dealId));
      const waiting = rows.filter((x) => x.result === 'unsettled').map((x) => x.id);
      expect(waiting).toHaveLength(10);
      const again = await CheckEverything.run(A.store, { dealId, items: waiting });
      await A.backend.idle();
      expect(again).toMatchObject({ ok: false, error: { reason: 'incomplete', unchecked: { items: waiting.length } } });
      if (again.ok) throw new Error('Expected an incomplete recheck failure');
      expect(render('check', null, again, 'json').code).toBe(1);
      expect(render('check', null, again, 'text').text).toContain('Not complete');
    } finally {
      open();
    }
    const done = await CheckEverything.run(A.store, { dealId, items: ['b3', 'b15'] });
    await A.backend.idle();
    expectOk(done);
    await A.backend.close();
  }, processTimeout);

});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
