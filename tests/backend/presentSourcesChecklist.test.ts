// @vitest-environment node
import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { Mem, memRepo } from '../adapters/memRepo';
import { keepLines, pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { deal, itemsIn, seedCheckBaseline } from './reviewKit';

it.each([false, true])('holds only the checklist item with unavailable explicit evidence (deep=%s)', async (deep) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Permit.pdf']);
  const [agreement, amendment, permit] = records;
  keepLines(root, [agreement, { ...amendment, pc: 'remote' }, ...records.slice(2)]);
  const shared = new Mem();
  const affected = { id: 'affected', text: 'Confirm the agreement terms' };
  const independent = { id: 'independent', text: 'Confirm the permit' };
  seedCheckBaseline(shared, [affected, independent], (item) => item === affected ? [agreement, amendment] : [permit]);
  const judged = new Set<string>();
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    for (const { tag } of items) judged.add(tag);
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'ok',
        where: tag === affected.id ? [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }]
          : [{ doc: permit.docId, page: 1, quote: 'Contract 2' }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc',
    checklist: () => ({ broad: [affected, independent], sector: [], product: [] }),
    retry: { sleep: async () => {} },
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep }));
    expect([...judged]).toEqual([independent.id]);
    const checked = val(await ai.checklist('d1'));
    expect(checked.find(({ id }) => id === affected.id)?.result).toBe('unsettled');
    const checks = shared.read('checks-pc-d1.jsonl');
    expect(checks).toContain(amendment.name);
  } finally {
    await ai.close();
  }
});

it.each(['during call', 'confirmed departed'])('handles an explicit file lost %s', async (mode) => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf']);
  const [agreement, amendment] = records;
  if (mode === 'confirmed departed') {
    fs.unlinkSync(path.join(room, amendment.rel));
    keepLines(root, [...records, {
      v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: amendment.docId,
      left: { folder: room, rel: amendment.rel },
    }]);
  }
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  seedCheckBaseline(shared, [item], () => [agreement, amendment]);
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (items.length) fs.rmSync(path.join(room, amendment.rel), { force: true });
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'ok', where: [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc',
    checklist: () => ({ broad: [item], sector: [], product: [] }),
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    const [checked] = val(await ai.checklist('d1'));
    const result = mode === 'confirmed departed' ? 'satisfied' : 'unsettled';
    expect(checked).toMatchObject({ result, why: expect.stringContaining(amendment.name) });
  } finally {
    await ai.close();
  }
});
