import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The old tracker table, its row, cell and draft-grid classes, and the old source tiles no longer render anywhere,
// and `.chat .ref` only repeated the base `.ref` rules. Their CSS must not come back.
const DEAD_CLASSES = ['trk(?![\\w-])', 'trk-scroll', 'xrow', 'qrow', 'dgrid', 'dacts', 'stword', 'cellwrap'];
const DEAD_SOURCE_TILES = ['srcrow', 'tile2', 'srcline'];
const CHAT_REF_COPY = 'chat \\.ref(?![\\w-]| \\.rb\\.on)';
const DEAD = new RegExp([...DEAD_CLASSES, ...DEAD_SOURCE_TILES].map((c) => `\\.${c}`).concat(CHAT_REF_COPY).join('|'));

function selectorsIn(file: string): string[] {
  const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());
}

describe('the stylesheets', () => {
  it('hold no rule for the removed tracker table classes', () => {
    const selectors = ['src/styles.css', 'src/ui/ui.css'].flatMap(selectorsIn);
    expect(selectors.filter((s) => DEAD.test(s)).map((s) => s.slice(0, 80))).toEqual([]);
  });
});
