// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { nodeAi } from '../../src/backend/ai';
import * as ownReads from '../../src/backend/ownReads';
import { StandInService } from '../../src/backend/service';
import { Mem, memRepo } from '../adapters/memRepo';
import { pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { checkLines, deal, itemsIn, seedCheckBaseline } from './reviewKit';

it('stores the upload notice when check returns null without any document in the store', async () => {
  const { root, records: [record] } = roomAtScale(['Agreement.pdf']);
  const shared = new Mem();
  const item = { id: 'terms', text: 'Confirm the terms' };
  seedCheckBaseline(shared, [item], () => [record]);
  const asks: string[] = [];
  const service = new StandInService((call) => {
    asks.push(...itemsIn(call).map(({ tag }) => tag));
    return '{"items":[]}';
  });
  const message = 'Could not read  pages\nInvalid format';
  service.upload = async () => {
    throw Object.assign(new Error(message), { status: 415, provider: 'stand-in', model: 'standard' });
  };
  const { docs, keeper } = pc(root, 'office', service);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({
    docs, keeper, shared, service, repo, installId: 'pc',
    checklist: () => ({ broad: [item], sector: [], product: [] }),
  });
  const checks: ownReads.Checked[] = [];
  const read = ownReads.readRequiredChecklistHandful;
  const spy = vi.spyOn(ownReads, 'readRequiredChecklistHandful').mockImplementation((items, docs, options, required) =>
    read(items, docs, {
      ...options,
      check: async (...args) => {
        const reply = await options.check(...args);
        checks.push(reply);
        return reply;
      },
    }, required));
  try {
    val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect(checks).not.toHaveLength(0);
    expect(checks[0]).toBeNull();
    expect(asks).toEqual([]);
    const notice = `${record.name}: stand-in (standard): ${message}`;
    expect(checks.slice(1).some((reply) => {
      const seen = reply?.get(item.id);
      return seen?.kind === 'weak' && seen.why === notice;
    })).toBe(true);
    const line = checkLines(shared).filter(({ item: id }) => id === item.id).at(-1);
    expect(line).toMatchObject({ result: 'unsettled', docs: [], why: expect.stringContaining(notice) });
    expect(line.why.split(notice)).toHaveLength(2);
  } finally {
    spy.mockRestore();
    await ai.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
