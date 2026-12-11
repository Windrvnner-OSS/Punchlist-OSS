// @vitest-environment node
// Memory across repeated checks at deal scale: a 2,000-item deal checked again and again on one PC must not keep
// more memory after each check. Before the fix the backend held 1.7 GB more after the third check than after the first,
// and 3.6 GB in all after the fourth, until the PC ran out of memory.
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';
import v8 from 'node:v8';
import vm from 'node:vm';
import { pcApp, newDeal, StandInService } from './kit';
import { room, N_ITEMS, N_DOCS, recs } from './awayKit';
import { processTimeout } from '../deadlines';
import {
  isAgentAsk,
  agentWalks,
  isDescribeAsk,
  isAffectsAsk,
  isVerifyAsk,
  isHearAsk,
  itemsIn,
  OK,
  val,
  type Call,
  nth,
} from '../backend/reviewKit';

const CHECKS = 3;

/** a model that answers at once and finds every item satisfied */
const model = () => { const agent = agentWalks(); return new StandInService((x) => {
  const c = x as Call;
  if (isDescribeAsk(c)) return JSON.stringify({ summary: 'An agreement.', keywords: ['agreement'] });
  if (isAgentAsk(c)) return JSON.stringify(agent(c));
  const items = itemsIn(c);
  if (items.length) return JSON.stringify({ items: items.map((it) => ({ id: it.tag, ...OK(c) })) });
  if (isAffectsAsk(c)) return JSON.stringify({ items: [], findings: [] });
  if (isHearAsk(c)) return JSON.stringify({ affected: [] });
  if (isVerifyAsk(c)) return JSON.stringify({ stands: true });
  return JSON.stringify({
      text: [[{ sentence: 'It is signed.', cites: [1] }]], sources: [{ doc: nth(c, 1), page: 1 }],
    });
}); };

/** the heap in use, in MB, after a full garbage collection (`gc` is turned on here, so the test needs no node flag) */
v8.setFlagsFromString('--expose-gc'); const gc = vm.runInNewContext('gc') as () => void;
const heapMb = () => { gc(); gc(); return process.memoryUsage().heapUsed / 1e6; };

describe('memory across repeated checks', () => {
  const title = `a ${N_ITEMS}-item deal checked ${CHECKS} times keeps no more memory after each check`;
  it(title, async ({ onTestFailed }) => {
    const { root, vdr } = room();
    const svc = model();
    const A = await pcApp(root, 'Office', { service: svc, checklist: () => ({
      broad: Array.from({ length: N_ITEMS }, (_, index) => ({
        id: `b${index}`, text: `Agreement number ${index} is signed and dated`,
      })),
      product: [], sector: [],
    }) });
    const heap: number[] = [];
    let phase = 'indexing the 120-document room';
    onTestFailed(() => {
      const readings = heap.map(Math.round).join(', ');
      console.error(`Stalled at ${phase}. Completed ${heap.length} rounds. Heap MB: ${readings}`);
    });
    try {
      const dealId = await newDeal(A, 'Proseware', vdr, processTimeout);
      expect(recs(A, dealId)).toHaveLength(N_DOCS);
      for (let index = 0; index < CHECKS; index++) {
        phase = `deep check ${index + 1}`;
        const result = val(await A.backend.ai.checkAll!({ dealId, deep: true }));
        await A.backend.idle();
        expect(result, phase).toMatchObject({ itemsInRound: N_ITEMS, unchecked: { items: 0, findings: 0 } });
        expect(result.at, phase).not.toBeNull();
        svc.calls.length = 0; // The scripted model's prompt history is not retained by the app.
        heap.push(heapMb());
      }
    } finally {
      phase = 'draining the backend';
      await A.backend.close();
    }
    expect(heap[CHECKS - 1] - heap[0], `heap after each check, MB: ${heap.map(Math.round).join(', ')}`)
      .toBeLessThan(100);
  }, 150_000);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
