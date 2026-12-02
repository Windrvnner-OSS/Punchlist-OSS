import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The old tracker table, its row, cell and draft-grid classes, the old source tiles and other leftovers render nowhere,
// and `.chat .ref` only repeated the base `.ref` rules. Their CSS must not come back.
const DEAD_CLASSES = ['trk', 'trk-scroll', 'xrow', 'qrow', 'dgrid', 'dacts', 'stword', 'cellwrap'];
const DEAD_SOURCE_TILES = ['srcrow', 'tile2', 'srcline'];
// Classes no component renders (checked against every class name in src), left over from earlier screens.
const DEAD_LEFTOVERS = [
  'askrow', 'cfl-go', 'convo', 'crumb', 'ctxchip', 'ctxline', 'ctxtext', 'ctxx', 'dchip', 'dealhead', 'dealshead',
  'dedit-show', 'dhead', 'dlink', 'dochead', 'doclist', 'dprops', 'dragging', 'dscroll', 'evcard', 'eyebrow',
  'fl-path', 'fl-top', 'ftools', 'histhead', 'kicker', 'legend', 'listhead', 'modebadge', 'muted', 'ndlist', 'newsgrid',
  'pagehead', 'pasterow', 'rlbl', 'srchead', 'tile', 'tiles', 'withcomp',
];
const CHAT_REF_COPY = 'chat \\.ref(?![\\w-]| \\.rb\\.on)';
const DEAD_NAMES = [...DEAD_CLASSES, ...DEAD_SOURCE_TILES, ...DEAD_LEFTOVERS];
const DEAD = new RegExp(DEAD_NAMES.map((c) => `\\.${c}(?![\\w-])`).concat(CHAT_REF_COPY).join('|'));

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
