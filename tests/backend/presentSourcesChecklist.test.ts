// @vitest-environment node
import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { Mem, memRepo } from '../adapters/memRepo';
import { keepLines, pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { checkLines, deal, itemsIn, seedCheckBaseline } from './reviewKit';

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


it.each([
  { route: 'packed glance', width: 2, deep: false, cause: 'The pages could not be read.' },
  { route: 'wide glance', width: 1, deep: false, cause: 'The file is only on another PC.' },
  { route: 'standard check', width: 2, deep: true, cause: 'The pages could not be read.' },
])('holds an explicit source lost during the $route', async ({ width, deep, cause }) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf'], 2);
  const [agreement, amendment] = records;
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  seedCheckBaseline(shared, [item], () => records);
  let lost = false;
  let seenAmendment = false;
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (!seenAmendment && call.files.some(({ name }) => name.endsWith(amendment.name))) {
      seenAmendment = true;
      lost = true;
    }
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'ok',
        where: call.files.some(({ name }) => name.endsWith(agreement.name))
          ? [{ doc: agreement.docId, page: 1, quote: 'Contract 0' }]
          : [{ doc: amendment.docId, page: 1, quote: 'Contract 1' }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const wanted = docs.wanted;
  docs.wanted = (dealId, ids, mode) => {
    // If Standard incorrectly retries the held item, the source is available on the new attempt.
    if (deep && mode === 'model' && ids.includes(amendment.docId)) lost = false;
    return wanted(dealId, ids, mode);
  };
  const confirm = docs.confirmPresent;
  docs.confirmPresent = async (dealId, ids) => {
    const found = await confirm(dealId, ids);
    if (!lost || !ids.includes(amendment.docId)) return found;
    return {
      present: found.present.filter((id) => id !== amendment.docId),
      missing: [{ docId: amendment.docId, reason: `${amendment.name}: ${cause}` }],
    };
  };
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service: svc, repo, installId: 'pc', width,
    checklist: () => ({ broad: [item], sector: [], product: [] }),
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep }));
    if (!deep) {
      const looks = checkLines(shared).flatMap(({ looked }) => looked?.items ?? []);
      expect(looks).toContainEqual(expect.objectContaining({ item: item.id, result: 'held' }));
    }
    expect(val(await ai.checklist('d1'))[0]).toMatchObject({
      result: 'unsettled', why: expect.stringContaining(amendment.name),
    });
  } finally {
    await ai.close();
  }
});
