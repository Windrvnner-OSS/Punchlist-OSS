// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import path from 'node:path';
import { nodeAi } from '../../src/backend/ai';
import { CitationModel as StandInService } from './citationModel';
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
    expect([...judged].sort()).toEqual([affected.id, independent.id]);
    const checked = val(await ai.checklist('d1'));
    expect(checked).toEqual([
      expect.objectContaining({
        id: affected.id, result: 'satisfied', docs: [expect.objectContaining({ docId: agreement.docId })],
      }),
      expect.objectContaining({
        id: independent.id, result: 'satisfied', docs: [expect.objectContaining({ docId: permit.docId })],
      }),
    ]);
    const checks = shared.read('checks-pc-d1.jsonl');
    expect(checks).toContain(amendment.name);
  } finally {
    await ai.close();
  }
}, processTimeout);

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
}, processTimeout);


it.each([
  { route: 'packed glance', width: 2, deep: false, cause: 'The pages could not be read.' },
  { route: 'wide glance', width: 1, deep: false, cause: 'The file is only on another PC.' },
  { route: 'standard check', width: 2, deep: true, cause: 'The pages could not be read.' },
])('holds an explicit source lost during the $route', async ({ route, width, deep, cause }) => {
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
      result: route === 'packed glance' ? 'satisfied' : 'unsettled',
      why: route === 'packed glance' ? `${amendment.name}: ${cause}` : expect.stringContaining(amendment.name),
      ...(route === 'packed glance' ? { docs: [expect.objectContaining({ docId: agreement.docId })] } : {}),
    });
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each([
  { overturn: false, result: 'finding' },
  { overturn: true, result: 'satisfied' },
])('checks three explicit batches (overturn=$overturn)', async ({ overturn, result }) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Permit.pdf']);
  const evidence = records.slice(0, 3);
  const batches = [...evidence].sort((left, right) => left.docId.localeCompare(right.docId, 'en-US'));
  const [support, , last] = batches;
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  const shared = new Mem();
  seedCheckBaseline(shared, [item], () => evidence);
  const opened = new Map<string, string>();
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (items.length) {
      expect(call.files).toHaveLength(1);
      const { name } = call.files[0];
      if (!opened.has(name)) opened.set(name, call.prompt);
    }
    const changed = overturn && call.files.some(({ name }) => name.endsWith(last.name));
    const row = changed
      ? { result: 'ok', where: [{ doc: last.docId, page: 1, quote: `Contract ${evidence.indexOf(last)}` }] }
      : {
        result: 'finding', title: 'The terms differ', workstream: 'Legal', body: ['The contract terms differ. [^1]'],
        sources: [{ doc: support.docId, page: 1, quote: `Contract ${evidence.indexOf(support)}` }],
      };
    return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, ...row })) });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs: { ...docs, describe: undefined }, keeper, shared, service: svc, repo, installId: 'pc', width: 1,
    checklist: () => ({ broad: [item], sector: [], product: [] }),
    retry: { sleep: async () => {} },
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect([...opened.keys()].map((name) => batches.find((doc) => name.endsWith(doc.name))?.docId))
      .toEqual(batches.map(({ docId }) => docId));
    expect([...opened.values()][1]).toContain('The terms differ');
    expect(val(await ai.checklist('d1'))[0]?.result).toBe(result);
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each(['departed', 'unshown'] as const)('rejects later checklist citations to a %s source', async (mode) => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Other.pdf']);
  const [first, second] = records.slice(0, 2).sort((left, right) => left.docId < right.docId ? -1 : 1);
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  seedCheckBaseline(shared, [item], () => [first, second]);
  let later = false;
  const svc = new StandInService((call) => {
    const items = itemsIn(call);
    if (!items.length) return JSON.stringify({ items: [] });
    const firstBatch = call.files.some(({ name }) => name.endsWith(first.name));
    if (!firstBatch) {
      later = true;
      if (mode === 'departed') fs.rmSync(path.join(room, first.rel), { force: true });
    }
    const source = firstBatch || mode === 'departed' ? first : records[2];
    return JSON.stringify({
      items: items.map(({ tag }) => ({
        id: tag, result: 'finding', title: firstBatch ? 'The terms differ' : 'A different problem',
        workstream: 'Legal', body: ['The terms differ. [^1]'],
        sources: [{ doc: source.docId, page: 1, quote: `Contract ${records.indexOf(source)}` }],
      })),
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const confirm = docs.confirmPresent;
  let checkedLostCitation = false;
  docs.confirmPresent = (dealId, ids) => {
    if (later && ids.length === 1 && ids[0] === first.docId) checkedLostCitation = true;
    return confirm(dealId, ids);
  };
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs: { ...docs, describe: undefined }, keeper, shared, service: svc, repo, installId: 'pc', width: 1,
    checklist: () => ({ broad: [item], sector: [], product: [] }),
    retry: { sleep: async () => {} },
  });
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect(later).toBe(true);
    const [checked] = val(await ai.checklist('d1'));
    if (mode === 'departed') {
      expect(checked.result).toBe('unsettled');
      // A lost carried source must be removed before the separate fitted-citation check.
      expect(checkedLostCitation).toBe(false);
    } else {
      expect(checked.result).toBe('finding');
      const saved = val(await repo.get('finding', checked.findingId!));
      expect(saved?.envelope.data).toMatchObject({
        title: 'The terms differ', sources: [{ docId: first.docId }],
      });
    }
  } finally {
    await ai.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
