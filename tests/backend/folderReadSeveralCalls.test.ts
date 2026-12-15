// @vitest-environment node
/**
 * One chat turn with several folder reads and several searches (8.T8): it finishes whatever limits.modelAtOnce is,
 * the model calls in flight never pass the limit, and the folder reads run one after the other, each sized to its share
 * of the room (#480).
 */
import { describe, expect, it, vi } from 'vitest';
import { createGate } from '../../src/backend/modelGate';
import { AgentRun } from '../../src/backend/agentRun';
import { expectOk } from '../expectOk';
import { ask, doc, listed, setup } from './folderReadKit';

const setting = vi.hoisted(() => ({ modelAtOnce: 1 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get modelAtOnce() { return setting.modelAtOnce; } };
  return { ...actual, control: { ...actual.control, limits } };
});

/** two folders of 24 documents each (three batches of 8), and the words the searches look for */
const folders = ['07. Permits', '03. Finance'];
const recs = folders.flatMap((folder) => Array.from({ length: 24 }, (_v, i) => doc(`${folder}/D${i + 1}.pdf`, {
  summary: `A ${folder} document about lock-up ratio ${i}.`,
})));
const folderCalls = folders.map((folder) => ({ tool: 'folder', folder, lookFor: 'expiry dates' }));
const searches = ['ratio', 'lock-up', 'document'].map((query) => ({ tool: 'search', what: 'documents', query }));

describe('a chat turn of two folder reads and three searches (8.T8)', () => {
  it.each([1, 4, 8])('finishes at modelAtOnce %i within the limit, the folder reads one after the other', async (n) => {
    setting.modelAtOnce = n;
    let inFlight = 0;
    let most = 0;
    const slow = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 3));
      inFlight--;
      return { text: '', sources: [] };
    };
    const order: string[] = [];
    const reads = async (call: Parameters<typeof listed>[0]) => {
      order.push(listed(call)[0].path.split('/')[1]);
      return slow();
    };
    const rooms: number[] = [];
    const room = AgentRun.prototype.room;
    const spy = vi.spyOn(AgentRun.prototype, 'room').mockImplementation(function (this: AgentRun) {
      const size = room.call(this);
      rooms.push(size);
      return size;
    });
    const first = { tool: [...folderCalls, ...searches] };
    const turn = (_c: unknown, k: number) => (k === 1 ? first : { text: 'Done.', sources: [] });
    const gate = createGate({ max: () => setting.modelAtOnce });
    const s = setup(recs, turn, { reads, helps: slow, gate });
    const r = await s.ai.answer({ ...ask('Review both folders and search'), conversation: 'c1' });
    spy.mockRestore();
    expectOk(r);
    expect(s.batches).toHaveLength(6);
    expect(most).toBeLessThanOrEqual(n);
    expect(most).toBeGreaterThanOrEqual(Math.min(n, 3));
    // each folder's batches are together: the second folder starts after the first one's last batch
    expect(order).toEqual(['07. Permits', '07. Permits', '07. Permits', '03. Finance', '03. Finance', '03. Finance']);
    // the whole room is read once for the split, then each folder's read is sized to half of it
    expect(rooms.filter((size) => size === rooms[0] / 2)).toHaveLength(2);
    setting.modelAtOnce = 1;
  });
});
