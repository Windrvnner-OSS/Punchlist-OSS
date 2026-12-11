// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { Mem, memRepo } from '../adapters/memRepo';
import { pc } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { checkLines, deal, itemsIn, seedCheckBaseline, val } from './reviewKit';

vi.setConfig(processDeadlines('hookTimeout'));

it.each([{ route: 'packed', width: 2 }, { route: 'wide', width: 1 }])(
  'holds $route Fast work before asking on an incomplete selection',
  async ({ width }) => {
    const { root, records } = roomAtScale(['Agreement.pdf', 'Schedule.pdf', 'Amendment.pdf'], 3);
    const [agreement, , amendment] = records;
    const item = { id: 'terms', text: 'Confirm the agreement terms' };
    const shared = new Mem();
    seedCheckBaseline(shared, [item], () => records);
    const asked: string[] = [];
    const service = new StandInService((call) => {
      const rows = itemsIn(call);
      if (call.model === 'fast') asked.push(...rows.map(({ tag }) => tag));
      return JSON.stringify({ items: rows.map(({ tag }) => ({
        id: tag, result: 'ok', where: [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }],
      })) });
    });
    const { docs, keeper } = pc(root, 'office', service);
    const available = docs.records;
    docs.records = (id) => available(id).filter(({ docId }) => docId !== amendment.docId);
    const inventory = docs.all;
    docs.all = (id) => new Map(inventory(id)).set(amendment.docId, { ...amendment, readError: 'Unreadable' });
    const repo = memRepo();
    await deal(repo);
    const ai = nodeAi({
      docs, keeper, shared, service, repo, width, installId: 'pc',
      retry: { sleep: async () => {} },
      checklist: () => ({ broad: [item], sector: [], product: [] }),
    });
    try {
      val(await ai.checkAll({ dealId: 'd1' }));
      const looks = checkLines(shared).flatMap(({ looked }) => looked?.items ?? []);
      expect(looks).toContainEqual(expect.objectContaining({ item: item.id, result: 'held', docs: [] }));
      expect(asked).toEqual([]);
    } finally {
      await ai.close();
    }
  },
);
