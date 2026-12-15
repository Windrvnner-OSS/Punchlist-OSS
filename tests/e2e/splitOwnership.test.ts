import { describe, it, expect } from 'vitest';
import { owner } from '../../src/backend/rounds';
import { sha256 } from '../../src/domain/sha256';
import { PAIR_BLOCK } from './pairBlocks';

/** the share of random PC pairs in which one PC owns none of a round's blocks */
function pairsWithAnIdlePc(items: number, pairs: number) {
  const blocks = Math.ceil(items / PAIR_BLOCK);
  let idle = 0;
  for (let n = 0; n < pairs; n++) {
    const members = [sha256(`office ${n}`), sha256(`laptop ${n}`)];
    const owners = new Set(Array.from({ length: blocks }, (_, b) => owner(`block:check:${b}`, members)));
    if (owners.size < 2) idle++;
  }
  return idle / pairs;
}

describe('the two-PC cases give both PCs work', () => {
  it('a 100-item round leaves a PC with no block in fewer than 1 pair in 10,000', () => {
    // a split that leaves one PC idle makes 6b time out waiting for both PCs to work (10 items a block: 1 in 500)
    expect(pairsWithAnIdlePc(100, 20_000)).toBeLessThan(1 / 10_000);
  });
});
