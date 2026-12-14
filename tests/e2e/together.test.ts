// @vitest-environment node
// Two PCs working on one data room at the same time, on the real backend: they never pay twice for the same work.
// Each indexes its own copy of the data room; the documents map on the sync folder makes one document of each file; the
// checks and the descriptions are claimed there, so only one PC does each.
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { describe, it, expect, afterAll, vi } from 'vitest';
import { expectOk } from '../expectOk';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, put, pdf, pcApp, until, untilIndexed, StandInService } from './kit';
import { isAgentAsk, agentWalks, isDescribeAsk, itemsIn, nth } from '../backend/reviewKit';
import { CreateDeal } from '../../src/app/commands/deals';
import { startIndexing } from '../../src/app/indexing';

const LIST = () => ({ broad: [{ id: 'b1', text: 'The term sheet is signed' }], product: [{ id: 'p1', text: 'The financial model has been audited' }], sector: [] });
const roots: string[] = []; afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

/** a stand-in model that is slow enough for two PCs to overlap, and counts what it is asked */
function model() {
  const agent = agentWalks();
  const svc = new StandInService(async (c) => {
    await new Promise((r) => setTimeout(r, 40));
    const ref = (name: string) => new RegExp(`^(doc_[0-9a-f]{24}): (?:.*/)?${name}`, 'm').exec(c.prompt)?.[1];
    if (isDescribeAsk(c as any)) return JSON.stringify({ summary: 'A document.', keywords: [] });
    if (isAgentAsk(c as any)) return JSON.stringify(agent(c as any));
    const items = itemsIn(c as any);
    if (items.length)
      return JSON.stringify({
        items: items.map((it) =>
          /signed/.test(it.text)
            ? c.prompt.includes('Add "where"')
              ? {
                  id: it.tag,
                  result: 'ok',
                  where: [{ doc: ref('Term sheet.pdf') ?? nth(c as any, 1), page: 1, quote: 'signed' }],
                }
              : { id: it.tag, result: 'ok' }
            : { id: it.tag, result: 'more', need: 'The model audit report' },
        ),
      });
    return JSON.stringify({ text: [[{ sentence: 'ok', absent: true }]], sources: [] });
  });
  return svc;
}

describe('two PCs on one data room at once', () => {
  it('both index their own copy; each file is one document in the shared map; the first pass and the descriptions run once, not once per PC', async () => {
    const root = tmp(); roots.push(root); const sync = path.join(root, 'sync');
    const vdrA = path.join(root, 'vdr-office'), vdrB = path.join(root, 'vdr-laptop');          // each PC's own copy of the data room
    for (const v of [vdrA, vdrB]) { put(v, 'Term sheet.pdf', pdf('Term sheet signed by the lenders', 2)); put(v, 'Credit agreement.pdf', pdf('Credit agreement', 3)); put(v, 'Archive/Term sheet copy.pdf', pdf('Term sheet signed by the lenders', 2)); }
    const svcA = model(), svcB = model();
    // how each PC's first pass ended, for the message if the checks are not as expected
    const passes: string[] = [];
    const A = await pcApp(root, 'Office', { service: svcA, checklist: LIST, user: 'adoe', shared: sync });
    const r = await A.store.dispatch(CreateDeal, { name: 'Wingtip', folders: [{ path: vdrA, label: 'Data room',
      files: 0, size: '' }] });
    expectOk(r);
    const dealId = Object.keys(A.store.get().deals)[0];
    // on the laptop the deal's folder sits somewhere else: the laptop is told where (the folder pointer kept on that PC)
    fs.mkdirSync(path.join(root, 'local-Laptop'), { recursive: true }); fs.writeFileSync(path.join(root, 'local-Laptop', 'folders.json'), JSON.stringify({ [dealId]: { [vdrA]: vdrB } }));
    const B = await pcApp(root, 'Laptop', { service: svcB, checklist: LIST, user: 'sroe', shared: sync });
    await B.backend.repo.sync!();
    await B.store.boot();
    expect(B.store.get().deals[dealId]).toMatchObject({
      id: dealId, name: 'Project Wingtip',
      folders: [{ path: vdrA, label: 'Data room', files: 0, size: '' }],
    });
    expect(JSON.parse(fs.readFileSync(path.join(B.dirs.local, 'folders.json'), 'utf8')))
      .toEqual({ [dealId]: { [vdrA]: vdrB } });
    for (const [name, pc] of [['Office', A], ['Laptop', B]] as const) {
      const ai = pc.backend.ai as unknown as { firstPass: (dealId: string) => Promise<unknown> };
      const firstPass = ai.firstPass;
      ai.firstPass = async (id: string) => {
        const ended = await firstPass(id);
        passes.push(`${name}: ${JSON.stringify(ended).slice(0, 160)}`);
        return ended;
      };
    }
    // both PCs index at the same moment, each from its own copy of the folder
    await Promise.all([startIndexing(A.store, dealId, A.store.get().deals[dealId].folders), startIndexing(B.store, dealId, B.store.get().deals[dealId].folders)]);
    await untilIndexed(A, dealId, undefined, 'the office to finish indexing');
    await untilIndexed(B, dealId, undefined, 'the laptop to finish indexing');
    // Indexing starts no check: each PC runs the first pass a person's command would.
    const firstPass = (pc: typeof A) => (pc.backend.ai as unknown as { firstPass(id: string): Promise<unknown> })
      .firstPass(dealId);
    await Promise.all([firstPass(A), firstPass(B)]);
    // A PC can finish its share before the round watcher picks up a block released by the other PC.
    await until('the shared first pass to finish', async () => {
      const checked = await A.backend.ai.checked!(dealId);
      return checked.ok && checked.value.at !== null;
    });
    await Promise.all([A.backend.idle(), B.backend.idle()]);
    // one map: two documents, not three files and not two PCs' worth
    const map = (A.backend.docs as any).records(dealId) as { docId: string; name: string; copies?: unknown[] }[];
    expect(map.length).toBe(2); expect(map.find((d) => d.name === 'Term sheet.pdf' || d.name === 'Term sheet copy.pdf')!.copies?.length).toBe(1);
    expect(((B.backend.docs as any).records(dealId) as unknown[]).length).toBe(2);
    const sharedIds = map.map((document) => document.docId);
    expect(await B.backend.docs.confirmPresent!(dealId, sharedIds)).toEqual({ present: sharedIds, missing: [] });
    // the checklist was checked once, by one PC; each document read was described once
    const settles = (svc: typeof svcA) => svc.calls.filter((c) => itemsIn(c as any).length).length;
    const checks = settles(svcA) + settles(svcB);
    const one = [...svcA.calls, ...svcB.calls].filter((c) => isDescribeAsk(c as any)).length;
    // two items are passes of a pool under five, so both are sampled: one standard call settles both; the one it left
    // open goes back to the agent and is settled once more. All of it is done by one PC, none by the other.
    const calls = `checklist calls: Office ${settles(svcA)}, Laptop ${settles(svcB)}; `
      + `first passes: ${passes.join(' | ')}`;
    expect(checks, calls).toBe(2);
    expect(Math.min(settles(svcA), settles(svcB)), calls).toBe(0);
    expect(one).toBeLessThanOrEqual(2);
    // both PCs show the same results
    await A.store.refreshChecklist(dealId); await B.store.refreshChecklist(dealId);
    const rowsOf = (P: typeof A) => { const r = P.store.get().checklists[dealId]; return Array.isArray(r) ? r.map((x) => `${x.id}:${x.result}`).sort() : r; };
    expect(rowsOf(A)).toEqual(['b1:satisfied', 'p1:gap']); expect(rowsOf(B)).toEqual(rowsOf(A));
    await Promise.all([A.backend.close(), B.backend.close()]);
  }, processTimeout);
});

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
