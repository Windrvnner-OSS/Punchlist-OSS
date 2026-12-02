import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The old tracker table and its row, cell and draft-grid classes no longer render anywhere,
// and `.chat .ref` only repeated the base `.ref` rules. Their CSS must not come back.
const DEAD = /\.trk(?![\w-])|\.trk-scroll|\.xrow|\.qrow|\.dgrid|\.dacts|\.stword|\.cellwrap|\.chat \.ref(?![\w-]| \.rb\.on)/;

describe('the stylesheets', () => {
  it('hold no rule for the removed tracker table classes', () => {
    const selectors = ['src/styles.css', 'src/ui/ui.css'].flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()));
    expect(selectors.filter((s) => DEAD.test(s)).map((s) => s.slice(0, 80))).toEqual([]);
  });
});
