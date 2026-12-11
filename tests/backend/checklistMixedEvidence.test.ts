// @vitest-environment node
import { markedAgainst } from './comparisonFixture';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { CitationModel as StandInService } from './citationModel';
import { memRepo } from '../adapters/memRepo';
import { nodeAi } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import { pc } from './docsKit';
import { roomAtScale } from './presenceRoom';
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHED } from '../../src/backend/roomPath';
import { docsHash, type RoundDef } from '../../src/backend/rounds';
import { agentReads, checkLines, deal, doc, itemsIn, Mem, OK, setup, val } from './reviewKit';

const item = { id: 'terms', text: 'Confirm the agreement terms' };
const agreement = doc(1, 'Agreement.pdf');
const attachment = doc(2, 'Amendment.pdf', { folder: ATTACHED });

function seedPeerLook(shared: Mem, documents: DocRecord[], held: boolean, lookCount = 2) {
  const docList = documents.map(({ docId }) => docId);
  const plan: RoundDef = {
    id: 'r_peer', by: 'peer', kind: 'quick', docs: docsHash(docList), docList,
    sample: { percent: 10, least: 5 }, block: 1,
    pieces: [{
      key: 'item:terms', text: item.text, reason: 'new', stage: 'glance',
      ...(held ? { also: [documents[1].docId] } : {}),
    }],
  };
  const looked = {
    round: plan.id,
    items: [{
      item: item.id, result: held ? 'held' : 'finding', same: false,
      docs: documents.slice(0, held ? 1 : lookCount).map(({ docId }) => docId),
    }],
  };
  for (const [index, entry] of [{ plan }, { looked }].entries()) {
    shared.append('checks-peer-d1.jsonl', JSON.stringify({
      v: 1, at: '2026-11-12T09:00:00.000Z', pc: 'peer', n: index + 1, ...entry,
    }) + '\n');
  }
}

it.each(['agent', 'peer', 'held peer', 'blackline agent'])(
  'reads required and search-chosen evidence from the %s', async (route) => {
    const shared = new Mem();
    const blackline = route === 'blackline agent';
    const fromAgent = route === 'agent' || blackline;
    const clean = doc(3, 'Credit Agreement.pdf');
    const required = blackline
      ? doc(2, 'Credit Agreement Blackline.pdf', { relations: markedAgainst(clean) }) : attachment;
    const chosen = [agreement, required, ...(blackline ? [clean] : [])];
    const documents = [...chosen, ...Array.from({ length: 2000 - chosen.length }, (_, index) =>
      doc(index + 4, `Operations/File ${index + 1}.pdf`))];
    if (!fromAgent) seedPeerLook(shared, documents, route === 'held peer');
    const usual = agentReads({ d1: [agreement, required] });
    const { ai, calls, repo } = setup((call) => ({
      items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })),
    }), { d1: documents }, {
      agent: (call) => {
        const reply = usual(call);
        if (!call.prompt.includes('This is turn 1 of') || blackline) return reply;
        return { tool: 'read', docs: ['vdr/Agreement.pdf', 'Attachments/Amendment.pdf'] };
      },
      shared, installId: 'office', checklist: () => ({ broad: [item], product: [], sector: [] }),
    });
    try {
      await deal(repo);
      val(await ai.checkAll({ dealId: 'd1', deep: fromAgent }));
      const evidence = calls.filter((call) => itemsIn(call).length).map(({ files }) => files.map(({ name }) => name));
      const expected = chosen.map(({ name }) => expect.stringMatching(`__${name}$`));
      expect(evidence).toContainEqual(expect.arrayContaining(expected));
      expect(checkLines(shared).find(({ item: id }) => id === item.id)?.result).toBe('ok');
    } finally {
      await ai.close();
    }
  },
);

it('settles on surviving peer evidence without recording a candidate lost during the call', async () => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf']);
  const [departing, surviving] = records;
  const shared = new Mem();
  seedPeerLook(shared, records, false);
  const service = new StandInService((call) => {
    const items = itemsIn(call);
    if (items.length) fs.rmSync(path.join(room, departing.rel), { force: true });
    return JSON.stringify({ items: items.map(({ tag }) => ({
      id: tag, result: 'ok', where: [{ doc: surviving.docId, page: 1, quote: 'Contract 1' }],
    })) });
  });
  const { docs, keeper } = pc(root, 'office', service);
  const repo = memRepo();
  const ai = nodeAi({
    docs, keeper, shared, service, repo, installId: 'office',
    checklist: () => ({ broad: [item], product: [], sector: [] }),
  });
  try {
    await deal(repo);
    val(await ai.checkAll({ dealId: 'd1' }));
    expect(checkLines(shared).find(({ item: id }) => id === item.id)).toMatchObject({
      result: 'ok', docs: [surviving.docId], where: [{ docId: surviving.docId }],
    });
  } finally {
    await ai.close();
  }
}, processTimeout);

it('keeps a supported peer finding when a later unshown citation cannot replace it', async () => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf', 'Permit.pdf', 'Other.pdf']);
  const chosen = records.slice(0, 3).sort((left, right) => left.docId < right.docId ? -1 : 1);
  const [support, departing, last] = chosen;
  const shared = new Mem();
  seedPeerLook(shared, [...chosen, ...records.filter((record) => !chosen.includes(record))], false, 3);
  let later = false;
  const service = new StandInService((call) => {
    const items = itemsIn(call);
    const lastBatch = items.length && call.files.some(({ name }) => name.endsWith(last.name));
    if (lastBatch) {
      later = true;
      fs.rmSync(path.join(room, departing.rel), { force: true });
    }
    const source = lastBatch ? records[3] : support;
    return JSON.stringify({ items: items.map(({ tag }) => ({
      id: tag, result: 'finding', title: lastBatch ? 'Unsupported conclusion' : 'Supported conclusion',
      workstream: 'Legal', body: ['The terms differ. [^1]'],
      sources: [{ doc: source.docId, page: 1, quote: `Contract ${records.indexOf(source)}` }],
    })) });
  });
  const { docs, keeper } = pc(root, 'office', service);
  const repo = memRepo();
  const ai = nodeAi({
    docs: { ...docs, describe: undefined }, keeper, shared, service, repo, installId: 'office', width: 2,
    checklist: () => ({ broad: [item], product: [], sector: [] }),
    retry: { sleep: async () => {} },
  });
  try {
    await deal(repo);
    val(await ai.checkAll({ dealId: 'd1' }));
    expect(later).toBe(true);
    const [checked] = val(await ai.checklist('d1'));
    expect(checked.result).toBe('finding');
    const saved = val(await repo.get('finding', checked.findingId!));
    expect(saved?.envelope.data).toMatchObject({
      title: 'Supported conclusion', sources: [{ docId: support.docId }],
    });
  } finally {
    await ai.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
