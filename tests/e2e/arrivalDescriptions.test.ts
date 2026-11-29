// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { nodeDocuments } from '../../src/backend/documents';
import { isAffectsAsk, isDescribeAsk, itemsIn, listed, OK, sentNames, val } from '../backend/reviewKit';
import { newDeal, pcApp, pdf, put, StandInService, tmp, until } from './kit';

const EARLIER = 'Merger Agreement v3.pdf';
const LATEST = 'Merger Agreement v4.pdf';
const EARLIER_TEXT = 'The amber waiver requires written consent.';
const LATEST_TEXT = 'The draft sets the closing conditions.';
const SUMMARY = { summary: LATEST_TEXT, keywords: ['closing conditions'] };
const CHECKLIST = () => ({
  broad: [{ id: 'credit', text: 'The credit agreement has been executed.' }], product: [], sector: [],
});

function roomModel() {
  const screened: string[][] = [];
  const described: string[] = [];
  const service = new StandInService((call) => {
    const names = sentNames(call);
    if (isDescribeAsk(call)) {
      described.push(...names);
      return JSON.stringify({
        summary: names.includes(EARLIER) ? EARLIER_TEXT : 'An executed credit agreement.', keywords: [],
      });
    }
    if (isAffectsAsk(call)) {
      screened.push(names);
      if (!names.length) return JSON.stringify({ affected: [] });
      const latest = names.includes(LATEST) && listed(call).find((entry) => entry.path.endsWith(`/${LATEST}`));
      const descriptions = latest ? [{ docId: latest.id, ...SUMMARY }] : [];
      return JSON.stringify({ results: [...descriptions, { affected: [] }] });
    }
    const items = itemsIn(call);
    if (items.length) return JSON.stringify({ items: items.map((item) => ({ id: item.tag, ...OK(call) })) });
    const earlier = listed(call).find((entry) => entry.path.includes(EARLIER));
    const canCite = earlier && (names.includes(EARLIER) || call.system?.includes('You work in turns'));
    return JSON.stringify(canCite
      ? { text: `${EARLIER_TEXT} [1]`, sources: [{ doc: earlier.id, page: 1, quote: EARLIER_TEXT }] }
      : { text: 'No relevant passage was found.', sources: [] });
  });
  return { service, screened, described };
}

async function withRoom(run: (room: Awaited<ReturnType<typeof startRoom>>) => Promise<void>) {
  const root = tmp();
  try {
    const room = await startRoom(root);
    try { await run(room); }
    finally { await room.pc.backend.close(); }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function startRoom(root: string) {
  const vdr = path.join(root, 'Data Room');
  put(vdr, 'Financing/Credit Agreement.pdf', pdf('The credit agreement has been executed.'));
  const model = roomModel();
  const pc = await pcApp(root, 'Office', { service: model.service, checklist: CHECKLIST, settleMs: 20 });
  try {
    const dealId = await newDeal(pc, 'Proseware', vdr);
    const docs = pc.backend.docs as ReturnType<typeof nodeDocuments>;
    return {
      ...model, pc, vdr, dealId,
      record(name: string) {
        const entry = docs.records(dealId).find((doc) => doc.name === name);
        if (!entry) throw new Error(`Document was not indexed: ${name}`);
        return entry;
      },
      async reindex() {
        val(await docs.index(dealId, pc.store.get().deals[dealId].folders));
        await docs.settled(dealId);
        expect(val(await docs.poll(dealId)).done).toBe(true);
        await pc.backend.idle();
      },
    };
  } catch (error) {
    await pc.backend.close();
    throw error;
  }
}

it('finds an earlier draft by its indexed words and describes it on its first read', async () => {
  await withRoom(async ({ vdr, pc, dealId, record, reindex, screened, described }) => {
    put(vdr, `Financing/${EARLIER}`, pdf(EARLIER_TEXT));
    put(vdr, `Financing/${LATEST}`, pdf(LATEST_TEXT));
    await reindex();

    expect(screened).toEqual([[LATEST]]);
    const earlier = record(EARLIER);
    expect(earlier.summary).toBeUndefined();
    expect(record(LATEST)).toMatchObject(SUMMARY);

    const answer = val(await pc.backend.ai.answer({
      dealId, message: 'What does the amber waiver require?', history: [], model: 'standard',
    }));
    expect(answer.sources).toMatchObject([{ doc: EARLIER, docId: earlier.docId, loc: 'p. 1' }]);
    await until('the earlier draft description', () => record(EARLIER).summary !== undefined);
    expect(record(EARLIER).summary).toBe(EARLIER_TEXT);
    expect(described.filter((name) => name === EARLIER)).toHaveLength(1);
  });
});

it('keeps the arrival description when a byte-identical copy is indexed at another path', async () => {
  await withRoom(async ({ vdr, pc, dealId, record, reindex, screened, described, service }) => {
    const original = `Financing/${LATEST}`;
    put(vdr, original, pdf(LATEST_TEXT));
    await reindex();
    expect(screened).toEqual([[LATEST]]);
    const indexed = record(LATEST);
    expect(indexed).toMatchObject(SUMMARY);
    const before = { screened: screened.length, described: described.length, uploads: service.uploads };

    fs.mkdirSync(path.join(vdr, 'Closing'));
    const copy = 'Merger Agreement closing copy.pdf';
    fs.copyFileSync(path.join(vdr, original), path.join(vdr, 'Closing', copy));
    await reindex();

    const places = val(await pc.backend.docs.places(dealId, indexed.docId));
    expect(places.map(({ name }) => name).sort()).toEqual([copy, LATEST].sort());
    expect(record(LATEST)).toMatchObject({ docId: indexed.docId, ...SUMMARY });
    expect({ screened: screened.length, described: described.length, uploads: service.uploads }).toEqual(before);
  });
});
