import { expectOk } from '../expectOk';
import { describe, it, expect } from 'vitest';
import { contract } from './contract';
import { Mem, memRepo, refuse, quota } from './memRepo';
import { mockDocuments } from './mocks';

const at = () => '2026-11-09T10:00:00.000Z';

contract('repository change files', () => {
  const shared = new Mem();
  return {
    repo: memRepo(at, { shared }),
    other: () => memRepo(at, { shared, label: 'Another PC' }),
    refuseSecondWrite: () => { refuse(shared, () => true, quota, 1); },
  };
});

describe('mock document service', () => {
  it('indexes to completion and announces once', async () => {
    let announced = 0;
    const docs = mockDocuments({ latency: [0, 0], onIndexed: () => { announced++; } });
    const started = await docs.index('d1', [{
      path: 'C:/Deals/Proseware/A', label: 'A', files: 40, size: '0.1 GB', indexed: 0, reviewed: 0,
    }]);
    expectOk(started);
    let done = false; let polls = 0;
    while (!done && polls++ < 60) {
      const p = await docs.poll('d1');
      expectOk(p);
      if (p.ok) done = p.value.done;
    }
    expect(done).toBe(true); expect(announced).toBe(1);
    await docs.poll('d1'); expect(announced).toBe(1);
  });
});
