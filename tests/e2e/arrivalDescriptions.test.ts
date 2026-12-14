import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { nodeDocuments } from '../../src/backend/documents';
import {
  agentWalks, isAgentAsk, isAffectsAsk, isDescribeAsk, itemsIn, listed, OK, sentNames, val,
} from '../backend/reviewKit';
import { newDeal, pcApp, pdf, put, StandInService, tmp, until, untilIndexed } from './kit';

vi.setConfig(processDeadlines('testTimeout'));

const LATEST = 'Merger Agreement v4.pdf';
const LATEST_TEXT = 'The draft sets the closing conditions.';
const SUMMARY = { summary: LATEST_TEXT, keywords: ['closing conditions'] };
const CHECKLIST = () => ({
  broad: [{ id: 'credit', text: 'The credit agreement has been executed.' }], product: [], sector: [],
});

/** a model that describes whatever the screening question attaches, and counts every call that reads a file */
function roomModel() {
  const screened: string[][] = [];
  const described: string[] = [];
  const agent = agentWalks();
  const service = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(agent(call));
    if (isDescribeAsk(call)) {
      described.push(...sentNames(call));
      return JSON.stringify({ summary: 'An executed credit agreement.', keywords: [] });
    }
    if (isAffectsAsk(call)) {
      screened.push(sentNames(call));
      const latest = listed(call).find((entry) => entry.path.endsWith(`/${LATEST}`));
      const descriptions = latest ? [{ docId: latest.id, ...SUMMARY }] : [];
      return JSON.stringify({ affected: [], descriptions });
    }
    const items = itemsIn(call);
    return JSON.stringify({ items: items.map((item) => ({ id: item.tag, ...OK(call) })) });
  });
  return { service, screened, described };
}

it('keeps the arrival description when a byte-identical copy is indexed at another path', async () => {
  const root = tmp();
  try {
    const vdr = path.join(root, 'Data Room');
    put(vdr, 'Financing/Credit Agreement.pdf', pdf('The credit agreement has been executed.'));
    const { service, screened, described } = roomModel();
    const pc = await pcApp(root, 'Office', { service, checklist: CHECKLIST, settleMs: 20 });
    try {
      const dealId = await newDeal(pc, 'Proseware', vdr);
      await until('the first check', () => pc.store.get().deals[dealId].stage === 'ready');
      await pc.backend.idle();
      const docs = pc.backend.docs as ReturnType<typeof nodeDocuments>;
      const record = () => docs.records(dealId).find((doc) => doc.name === LATEST)!;
      const reindex = async () => {
        val(await docs.index(dealId, pc.store.get().deals[dealId].folders));
        await docs.settled(dealId);
        await untilIndexed(pc, dealId);
        // Indexing starts no check: the first pass screens the arrival, as a person's check would.
        await (pc.backend.ai as typeof pc.backend.ai & { firstPass(id: string): Promise<unknown> }).firstPass(dealId);
        await pc.backend.idle();
      };
      put(vdr, `Financing/${LATEST}`, pdf(LATEST_TEXT));
      await reindex();
      expect(screened).toEqual([[LATEST]]);
      expect(record()).toMatchObject(SUMMARY);
      const before = { screened: screened.length, described: described.length, uploads: service.uploads };

      fs.mkdirSync(path.join(vdr, 'Closing'));
      const copy = 'Merger Agreement closing copy.pdf';
      fs.copyFileSync(path.join(vdr, 'Financing', LATEST), path.join(vdr, 'Closing', copy));
      await reindex();

      const places = val(await pc.backend.docs.places(dealId, record().docId));
      expect(places.map(({ name }) => name).sort()).toEqual([copy, LATEST].sort());
      expect(record()).toMatchObject(SUMMARY);
      expect({ screened: screened.length, described: described.length, uploads: service.uploads }).toEqual(before);
    } finally {
      await pc.backend.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);
