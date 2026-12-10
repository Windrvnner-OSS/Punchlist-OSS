// @vitest-environment node
// A PC's own notes and check files are kept whole: lines lost from the synced copy are put back from the copy kept on the
// PC, before the file is read or written again.
import { describe, it, expect } from 'vitest';
import { wholeLines } from '../../src/backend/ownFile';
import { nodeAi, type AiDocs } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo } from '../adapters/memRepo';
import { Mem, recordsIn } from './reviewKit';

describe('own files', () => {
  it('the check log: results lost from the synced copy are back when it is read again, and every PC reads them', async () => {
    const shared = new Mem(), local = new Mem(); const repo = memRepo();
    await repo.transaction({ writes: [{ kind: 'deal', id: 'd1', data: { id: 'd1', name: 'Proseware' }, expectedRev: null }], index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] } });
    const more = { items: [{ id: 'b1', result: 'more', need: 'the audit report' }] };
    const isCheck = (c: { prompt: string }) => c.prompt.includes('Check each of these');
    // the check agent, which has no document to cite, says the item is a gap
    const isAgent = (c: { system?: string }) => !!c.system?.includes('You are checking a batch');
    const audited = (c: { prompt: string }) =>
      recordsIn(c.prompt).find((m) => m.text.startsWith('The model is audited'))!;
    const gap = (c: { prompt: string }) => ({ items: [{ id: audited(c).tag, result: 'gap' }] });
    const svc = new StandInService((c) => JSON.stringify(isAgent(c) ? gap(c) : isCheck(c) ? more : {}));
    const docs: AiDocs = {
      attachedRoom: () => 'Attachments',
      records: () => [{ docId: 'doc_1', hash: 'h', name: 'A.pdf', folder: 'vdr', rel: 'A.pdf', size: 1, pages: 1 }],
      wanted: async () => [{ docId: 'doc_1', name: 'A.pdf', read: async () => new TextEncoder().encode('A') }],
    };
    const make = (installId: string, loc?: Mem) => nodeAi({
      service: svc, docs, keeper: new StoreKeeper(svc, new Mem(), { recheckMs: 0 }),
      repo, shared, local: loc ?? new Mem(), installId,
      checklist: () => ({ broad: [{ id: 'b1', text: 'The model is audited' }], product: [], sector: [] }),
    });
    const office = make('office', local);
    expect((await office.firstPass('d1')).ok).toBe(true); expect((await office.gaps('d1') as any).value).toEqual([{ title: 'The model is audited' }]);
    shared.files.clear();                                     // the sync client lost every line
    expect((await make('home').gaps('d1') as any).value).toEqual([]);                  // a PC reading now sees nothing yet
    // Verified evidence stays visible even though this listing has lost it.
    expect((await office.gaps('d1') as any).value).toEqual([{ title: 'The model is audited' }]);
    // A partial listing does not authorize repair.
    expect((await make('home').gaps('d1') as any).value).toEqual([]);
  });

  it('counts a line once across a file, a conflict copy of it and a read again, and keeps only the key it is given for each', () => {
    const once = new Set<string>(); const long = (n: number) => `{"v":1,"n":${n},"text":"${'x'.repeat(500)}"}`; const key = (l: string) => `k${l.length}:${l.slice(0, 12)}`;
    const read = (text: string) => wholeLines(text, 0, once, key);
    expect(read(`${long(1)}\n${long(2)}\n`)).toEqual([long(1), long(2)]);
    expect(read(`${long(1)}\n${long(2)}\n${long(3)}\n`)).toEqual([long(3)]);   // the whole file read again: only the new line
    expect(read(`${long(2)}\n${long(4)}\n${long(5)}`)).toEqual([long(4)]);      // a conflict copy; a last line with no end is not there yet
    expect([...once]).toEqual([1, 2, 3, 4].map((n) => key(long(n))));         // the keys, not the lines, which could hold the whole text
  });
});
